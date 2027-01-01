// The cases: at least one for every tool. Each is
//   { tool, name, group, args, check(result, page, t), firefox?: { error } }
// plus, when needed:
//   page          fixture page to open first, through `navigate`
//   setup(t,page) steps before the call; run(t,page) replaces the single call
//   expectsError  the reply is meant to be an error, and `check` reads it
//   alone         the case gets a browser of its own
//   browsers      only these browsers
//   unlinked      Firefox only: the native helper is not registered, so nothing links
//   timeout       ms for the call (default 20000)
//   cleanup(t)    runs whatever happened
//   incognito     with run.mjs --incognito these replace the fields above. Also:
//                   refused   AutoDOM must answer with this error there
//                   notThere  the case cannot be there at all: the reason, or a function of
//                             the browser's name that gives it
// `firefox.error` marks an approved limitation: on Firefox the case passes only
// when the tool returns that error. A check should read the page, not trust the reply.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FIREFOX_ID } from "../../scripts/firefox-manifest.mjs";
import { PAGE_NOTE } from "../../server/page-text.js";
import { PLAIN_HOSTS, RESTRICTED_HOST } from "./firefox.mjs";
import { freePort } from "./mcp-client.mjs";

export const GROUPS = [
  "core", "frames", "shadow", "editable", "files", "tabs", "dialogs", "csp", "restricted",
  "network", "emulation", "capture", "lifecycle", "storage", "media", "workflows", "server",
];

export const cases = [];

const { equal, notEqual, deepEqual, ok, match } = assert;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const inGroup = (group, defaults = {}) => (tool, name, test) => cases.push({ tool, name, group, ...defaults, ...test });

// `<tool or option> is not possible in Firefox: <reason>`. emulate can do some of its
// options, so its error must name the one it cannot.
function notInFirefox(what, option) {
  assert.ok(what !== "emulate" || option, "name the option of emulate");
  const rest = option ? ` ${option.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}` : "\\b.*";
  return { error: new RegExp(`^${what}${rest} is not possible in Firefox: \\S`) };
}

const events = (page) => page.eval("events.slice()");
async function sawEvent(page, event) {
  const seen = await events(page);
  ok(seen.includes(event), `the page did not see ${event}; it saw ${seen.join(", ") || "nothing"}`);
}
// Brings AutoDOM's tab forward, for what a browser holds back in a tab never shown.
async function toFront(t) {
  const { json } = await t.must("list_tabs", { all: true });
  const target = json.tabs.find((x) => x.url.includes(t.key));
  const before = json.tabs.find((x) => x.active && x.windowId === target.windowId);
  if (before?.url.includes(t.key)) return;
  t.undo(() => t.extension(`chrome.tabs.update(${before.id}, { active: true }).then(() => true)`));
  await t.must("switch_tab", { tabId: target.id, focus: true });
}
// Calls a tool as the side panel does, on the tab in front. For tools the server does not offer.
const fromPanel = async (t, tool, params = {}) =>
  t.stub?.tool === tool ? t.stub.reply : (await toFront(t), t.driver.panel({ type: "CHAT_TOOL_CALL", tool, params, requestId: "e2e" }));
// The user's answer in the side panel to the action that waits under this number.
async function answerInPanel(t, confirmId, approved = true) {
  const asked = async () => (await t.driver.panel({ type: "APPROVALS_LIST" })).approvals.find((a) => a.confirmId === confirmId);
  const request = await eventually(asked, Boolean, "the side panel shows no such question");
  const { ok: sent, error } = await t.driver.panel({ type: "APPROVAL_DECIDE", clientId: request.clientId, confirmId, approved });
  ok(sent, `the answer was refused: ${error}`);
  return request;
}
// Which fields the last audit line of the tool has.
async function auditKeys(t, tool) {
  const audit = join(t.home, ".autodom", "audit");
  const lines = () => readdirSync(audit).flatMap((name) => readFileSync(join(audit, name), "utf8").trim().split("\n")).map((line) => JSON.parse(line));
  const last = await eventually(() => lines().filter((e) => e.tool === tool).at(-1), Boolean, `no ${tool} in the audit log`);
  return Object.keys(last).sort();
}
const titled = (page, title) => eventually(() => page.eval("document.title").catch(() => ""), (now) => now === title, `the title is not "${title}"`);
const valueOf = (page, id) => page.eval(`document.getElementById("${id}").value`);

// For "returns when the page has loaded". Reading the page would itself wait for a
// navigation in progress, so compare its load time with when the tool returned.
const timed = (tool, args) => async (t) => ({ ...(await t.call(tool, args(t))), returnedAt: Date.now() });
async function loadedFirst(r, page) {
  const [origin, loadStart] = await page.eval("[performance.timeOrigin, performance.getEntriesByType('navigation')[0].loadEventStart]");
  ok(loadStart > 0, "the page has still not loaded");
  const loadedAt = origin + loadStart;
  ok(r.returnedAt >= loadedAt - 100, `it returned ${Math.round(loadedAt - r.returnedAt)} ms before the page had loaded`);
}

// A text that shows only while the tool is already waiting. A tool that does not
// wait returns before that, however slow the machine is.
const untilShown = (tool, args) => ({
  run: async (t, page) => {
    equal(await page.eval(`document.getElementById("late").hidden`), true);
    const show = sleep(1000).then(() => page.eval(`((document.getElementById("late").hidden = false), Date.now())`));
    const [r, shownAt] = await Promise.all([timed(tool, () => args)(t), show]);
    return { ...r, shownAt };
  },
  check: (r) => ok(r.returnedAt >= r.shownAt, `it returned ${r.shownAt - r.returnedAt} ms before the text was shown`),
});

async function eventually(read, accept, what, timeout = 4000) {
  const deadline = Date.now() + timeout;
  let value;
  do {
    value = await read();
    if (accept(value)) return value;
    await sleep(60);
  } while (Date.now() < deadline);
  assert.fail(`${what}; last seen: ${JSON.stringify(value)}`);
}

// Width and height of a PNG, JPEG or WebP.
function imageSize({ data }) {
  const b = Buffer.from(data, "base64");
  if (b.readUInt32BE(0) === 0x89504e47) return { type: "png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.toString("latin1", 0, 4) === "RIFF") {
    const kind = b.toString("latin1", 12, 16);
    if (kind === "VP8X") return { type: "webp", width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (kind === "VP8L") return { type: "webp", width: 1 + (b.readUInt32LE(21) & 0x3fff), height: 1 + ((b.readUInt32LE(21) >> 14) & 0x3fff) };
    return { type: "webp", width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  for (let i = 2; i < b.length; ) {
    if (b[i] !== 0xff) break;
    if (b[i + 1] >= 0xc0 && b[i + 1] <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(b[i + 1])) return { type: "jpeg", height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    i += 2 + b.readUInt16BE(i + 2);
  }
  assert.fail("not a PNG, JPEG or WebP image");
}

// ─── core ────────────────────────────────────────────────────
{
  const core = inGroup("core", { page: "/basic" });

  core("navigate", "opens a URL", {
    page: undefined,
    args: (t) => ({ url: t.url("/basic") }),
    check: async (_, page) => equal(await page.eval("document.title"), "Basic"),
  });
  core("navigate", "returns with the session's first page loaded", {
    page: undefined,
    alone: true,
    run: timed("navigate", (t) => ({ url: t.url("/basic?wait=500") })),
    check: async (r, page, t) => {
      equal(r.json.url, t.url("/basic?wait=500"));
      equal(await page.eval("document.title"), "Basic");
      await loadedFirst(r, page);
    },
  });
  core("navigate", "goes back and forward", {
    run: async (t) => {
      await t.must("navigate", { url: t.url("/second") });
      return t.call("navigate", { action: "back" });
    },
    check: async (_, page, t) => {
      await titled(page, "Basic");
      await t.must("navigate", { action: "forward" });
      await titled(page, "Second");
    },
  });
  core("navigate", "back: an entry of the same page", {
    setup: (_, page) => page.eval(`void (location.hash = "part")`),
    args: { action: "back" },
    check: async (_, page) => {
      await eventually(() => page.eval("location.hash"), (hash) => hash === "", "still at #part");
      equal(await page.eval("document.title"), "Basic");
    },
  });
  core("navigate", "forward: an error at the end of the history", {
    args: { action: "forward" },
    expectsError: true,
    check: (r) => match(String(r.error), /no next page/),
  });
  // A page that goes on before it has loaded replaces its entry in the history.
  const hasLoaded = async (page, title) => {
    await titled(page, title);
    await eventually(() => page.eval("performance.getEntriesByType('navigation')[0].loadEventEnd > 0"), Boolean, `"${title}" has not loaded`);
  };
  // Tabs of the user's, with everything off that opens a debugger session there.
  const usersPage = (t, path) => t.extension(`chrome.tabs.create({ url: ${JSON.stringify(t.url(path))}, active: false }).then((tab) => tab.id)`);
  const notDebugged = async (t, tabId) => {
    if (t.browser === "chrome") equal(await t.extension(`chrome.debugger.attach({ tabId: ${tabId} }, "1.3").then(() => chrome.debugger.detach({ tabId: ${tabId} })).then(() => "free", String)`), "free");
  };
  core("navigate", "back: in a tab of the user's, without a debugging bar", {
    page: undefined,
    run: async (t, page) => {
      const tabId = await usersPage(t, "/basic");
      await hasLoaded(page, "Basic");
      await page.eval(`void setTimeout(() => (location.href = ${JSON.stringify(t.url("/second"))}))`);
      await titled(page, "Second");
      await t.must("pin_tab", { tabId });
      return { ...(await t.call("navigate", { action: "back" })), tabId };
    },
    check: async (r, page, t) => {
      await titled(page, "Basic");
      await notDebugged(t, r.tabId);
    },
  });
  core("navigate", "back: waits for a page that is slow to come", {
    page: "/basic?wait=1200",
    run: async (t, page) => {
      await t.must("navigate", { url: t.url("/second") });
      await titled(page, "Second");
      await page.eval(`void (document.cookie = "changed=" + Date.now())`); // Chrome then loads the page anew
      return timed("navigate", () => ({ action: "back" }))(t);
    },
    check: async (r, page) => {
      equal(r.json.success, true, r.text);
      equal(await page.eval("document.title"), "Basic");
    },
  });
  core("navigate", "forward: a page that goes somewhere by itself is not taken for it", {
    page: undefined,
    run: async (t, page) => {
      const tabId = await usersPage(t, "/basic");
      await hasLoaded(page, "Basic");
      await page.eval(`void (location.hash = "a", location.hash = "b")`); // a history the page cannot see the end of
      await t.must("pin_tab", { tabId });
      await page.eval(`void fetch("/api/item?wait=500").then(() => (location.href = ${JSON.stringify(t.url("/second"))}))`);
      return t.call("navigate", { action: "forward" });
    },
    expectsError: true,
    check: (r) => match(String(r.error), /did not go forward: the page went by itself to .*\/second/),
  });
  core("navigate", "back: an error on the first page of a tab", {
    page: undefined,
    run: async (t, page) => {
      const tabId = await usersPage(t, "/basic");
      await titled(page, "Basic");
      await t.must("pin_tab", { tabId });
      return t.call("navigate", { action: "back" });
    },
    expectsError: true,
    check: async (r, page) => {
      match(String(r.error), /no previous page/);
      equal(await page.eval("document.title"), "Basic");
    },
  });
  core("navigate", "reloads", {
    setup: (_, page) => page.eval("window.old = true"),
    args: { action: "reload" },
    check: async (_, page) => equal(await page.eval("typeof window.old"), "undefined"),
  });
  // Not blocked by a dialog, only slow to take a script.
  core("double_click", "on a page that is still loading: waits for it", {
    page: undefined,
    alone: true,
    run: async (t) => {
      await t.must("navigate", { url: t.url("/slow-load"), waitUntil: "none" });
      return t.call("double_click", { selector: "#go" });
    },
    check: (_, page) => sawEvent(page, "dblclick:go"),
  });
  core("double_click", "on a page that is busy for some seconds: waits for it", {
    page: "/busy",
    alone: true,
    setup: async (_, page) => {
      await page.eval("spin(4000)");
      await sleep(200);
    },
    args: { selector: "#go" },
    check: (_, page) => sawEvent(page, "dblclick:go"),
  });
  core("double_click", "on a page blocked by a dialog AutoDOM does not know: says so in time", {
    browsers: ["chrome"], // Firefox still runs scripts there, and the click works
    page: undefined,
    alone: true,
    setup: async (t) => {
      const tabId = await t.extension(`(async () => {
        const { id } = await chrome.tabs.create({ url: ${JSON.stringify(t.url("/dialogs"))}, active: false });
        while ((await chrome.tabs.get(id)).status !== "complete" || !(await chrome.tabs.get(id)).url.startsWith("http")) await new Promise((r) => setTimeout(r, 50));
        return id;
      })()`);
      await t.must("pin_tab", { tabId });
      await t.must("get_console_logs", {}); // headless Chrome closes the dialogs of a tab nobody is attached to
      await t.extension(`(chrome.scripting.executeScript({ target: { tabId: ${tabId} }, func: () => document.getElementById("confirm").click() }).catch(() => {}), new Promise((r) => setTimeout(r, 500, true)))`);
    },
    args: { selector: "#after" },
    timeout: 32000, // the call's own limit is 30 s
    expectsError: true,
    check: (r) => equal(r.error, "PAGE_BLOCKED"),
  });
  core("get_page_info", "reads title and URL", {
    check: (r, _, t) => {
      equal(r.json.title, "Basic");
      equal(r.json.url, t.url("/basic"));
    },
  });

  core("take_snapshot", "interactive: lists controls with usable refs", {
    check: async (r, page, t) => {
      const ref = /(@e\d+) button "Go/.exec(r.text)?.[1];
      ok(ref, `no ref for the Go button in: ${r.text}`);
      await t.must("click", { ref });
      await sawEvent(page, "click:go");
    },
  });
  core("take_snapshot", "ax: reads the accessibility tree", {
    args: { mode: "ax" },
    check: (r) => match(r.text, /button "Go/),
    firefox: notInFirefox("take_snapshot"),
  });
  core("take_snapshot", "tree: reads the DOM", { args: { mode: "tree" }, check: (r) => match(r.text, /Hello Fixture/) });
  core("take_snapshot", "diff: reports what changed", {
    setup: async (t, page) => {
      await t.must("take_snapshot", {});
      await page.eval(`void document.body.insertAdjacentHTML("afterbegin", '<button id="fresh">Fresh button</button>')`);
    },
    args: { mode: "diff" },
    check: (r) => match(r.text, /1 added[\s\S]*Fresh button/),
  });

  core("click", "by selector", { args: { selector: "#go" }, check: (_, page) => sawEvent(page, "click:go") });
  core("click", "by text", { args: { text: "Go" }, check: (_, page) => sawEvent(page, "click:go") });
  core("click", "follows a link", {
    args: { selector: "#next" },
    check: async (_, __, t) => {
      await eventually(() => t.page(`/second?${t.key}`).exists(), Boolean, "the link was not followed");
    },
  });
  core("double_click", "sends dblclick", { args: { selector: "#go" }, check: (_, page) => sawEvent(page, "dblclick:go") });
  core("right_click", "sends contextmenu", { args: { selector: "#go" }, check: (_, page) => sawEvent(page, "contextmenu:go") });
  core("middle_click", "sends auxclick", { args: { selector: "#go" }, check: (_, page) => sawEvent(page, "auxclick:go") });
  core("force_click", "clicks a hidden element", { args: { selector: "#hidden" }, check: (_, page) => sawEvent(page, "click:hidden") });

  const centre = (id) => async (_, page) => {
    const [x, y] = await page.eval(`(() => { const b = document.getElementById("${id}").getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()`);
    return { x, y };
  };
  core("click_at_coordinates", "clicks what is at the point", { args: centre("go"), check: (_, page) => sawEvent(page, "click:go") });
  core("click_at_coordinates", "trusted: sends a real click", {
    args: async (t, page) => ({ ...(await centre("go")(t, page)), trusted: true }),
    check: async (_, page) => {
      await sawEvent(page, "click:go");
      equal(await page.eval("trusted.click"), true);
    },
    firefox: notInFirefox("click_at_coordinates"),
  });

  core("hover", "sends mouseover", { args: { selector: "#go" }, check: (_, page) => sawEvent(page, "mouseover:go") });
  core("hover", "trusted: makes the element :hover", {
    args: { selector: "#go", trusted: true, holdMs: 100 },
    check: async (_, page) => {
      equal(await page.eval("trusted.mouseover"), true);
      equal(await page.eval(`document.getElementById("go").matches(":hover")`), true);
    },
    firefox: notInFirefox("hover"),
  });

  // Chrome holds real input back for 5 s and more in a page it does not show.
  const inTime = (tool, args) => async (t, page) => {
    equal(await page.eval("document.visibilityState"), "hidden");
    const started = Date.now();
    const reply = await t.call(tool, await args(t, page));
    return { ...reply, took: Date.now() - started };
  };
  const minimized = async (t) => {
    await toFront(t);
    const setState = (state) => t.extension(`chrome.windows.getLastFocused().then((w) => chrome.windows.update(w.id, { state: "${state}" })).then(() => true)`);
    t.undo(() => setState("normal"));
    await setState("minimized");
    await eventually(() => t.page(t.key).eval("document.visibilityState"), (state) => state === "hidden", "the page still shows");
  };
  core("click_at_coordinates", "trusted: is not held back on a hidden tab", {
    browsers: ["chrome"],
    run: inTime("click_at_coordinates", async (t, page) => ({ ...(await centre("go")(t, page)), trusted: true })),
    check: async (r, page) => {
      equal(await page.eval("trusted.click"), true);
      ok(r.took < 4000, `it took ${r.took} ms`);
    },
  });
  core("hover", "trusted: is not held back in a minimized window", {
    browsers: ["chrome"],
    setup: minimized,
    run: inTime("hover", () => ({ selector: "#go", trusted: true })),
    check: async (r, page) => {
      equal(await page.eval(`document.getElementById("go").matches(":hover")`), true);
      deepEqual(r.json.warnings, ["page_hidden"]);
      ok(r.took < 4000, `it took ${r.took} ms`);
    },
  });

  // A list that opens on click or focus and closes on blur, as menus and autocompletes do. Chrome
  // gives the page real focus with the input, so nothing is lost when AutoDOM stops pretending.
  const leftByUser = async (t) => {
    const { json } = await t.must("list_tabs", { all: true });
    const { windowId } = json.tabs.find((x) => x.url.includes(t.key));
    const other = json.tabs.find((x) => x.active && x.windowId === windowId).id;
    await toFront(t);
    await sleep(300);
    await t.extension(`chrome.tabs.update(${other}, { active: true }).then(() => true)`);
    await eventually(() => t.page(t.key).eval("[document.visibilityState, document.hasFocus()].join()"), (now) => now === "hidden,false", "the user has not left the page");
  };
  for (const [where, prepare] of [["a tab never shown", async () => {}], ["a tab the user has left", leftByUser], ["a minimized window", minimized]]) {
    for (const tool of ["click_at_coordinates", "hover", "drag_and_drop"]) {
      core(tool, `trusted, ${where}: the page gets no blur after it`, {
        browsers: ["chrome"],
        setup: async (t, page) => {
          await prepare(t);
          await page.eval(`void (document.body.insertAdjacentHTML("beforeend", '<ul id="list" hidden><li>one</li></ul>'),
            window.blurs = [], document.addEventListener("pointerdown", () => blurs.push("down"), true),
            ["blur", "focusout"].forEach((e) => addEventListener(e, () => ((list.hidden = true), blurs.push(e)), true)),
            document.getElementById("name").addEventListener("focus", () => (list.hidden = false)),
            document.getElementById("handle").addEventListener("pointerdown", () => (list.hidden = false)))`);
          if (tool === "hover") await page.eval(`document.getElementById("name").focus()`);
          equal(await page.eval("document.hasFocus()"), false, "the page has the focus already");
        },
        args: async (t, page) =>
          tool === "hover" ? { selector: "#go", trusted: true } : tool === "drag_and_drop" ? { sourceSelector: "#handle", deltaX: 40, deltaY: 20, mode: "mouse" } : { ...(await centre("name")(t, page)), trusted: true },
        check: async (_, page) => {
          await sleep(500);
          deepEqual(await page.eval("[!list.hidden, document.hasFocus(), blurs.filter((e) => e !== 'down')]"), [true, true, []]);
        },
      });
    }
  }

  core("type_text", "replaces a field's text", {
    setup: (_, page) => page.eval(`void (document.getElementById("name").value = "old")`),
    args: { selector: "#name", text: "Ada", clearFirst: true },
    check: async (_, page) => {
      equal(await valueOf(page, "name"), "Ada");
      await sawEvent(page, "input:name");
    },
  });
  core("fill_form", "fills several fields", {
    args: { fields: [{ selector: "#name", value: "Ada" }, { selector: "#notes", value: "line" }, { selector: "#colour", value: "g" }] },
    check: async (_, page) => deepEqual([await valueOf(page, "name"), await valueOf(page, "notes"), await valueOf(page, "colour")], ["Ada", "line", "g"]),
  });
  core("press_key", "sends the key to a field", {
    args: { key: "Enter", selector: "#name" },
    check: async (_, page) => {
      await sawEvent(page, "keydown:name:Enter");
      await sawEvent(page, "keyup:name:Enter");
    },
  });
  core("key_down", "sends only keydown", {
    args: { key: "Shift", selector: "#name" },
    check: async (_, page) => {
      await sawEvent(page, "keydown:name:Shift");
      ok(!(await events(page)).includes("keyup:name:Shift"));
    },
  });
  core("key_up", "sends only keyup", { args: { key: "Shift", selector: "#name" }, check: (_, page) => sawEvent(page, "keyup:name:Shift") });
  core("select_option", "by value", {
    args: { selector: "#colour", value: "b" },
    check: async (_, page) => {
      equal(await valueOf(page, "colour"), "b");
      await sawEvent(page, "change:colour");
    },
  });
  core("select_option", "by visible text", { args: { selector: "#colour", text: "Green" }, check: async (_, page) => equal(await valueOf(page, "colour"), "g") });
  for (const tool of ["right_click", "query_elements", "wait_for_element"]) {
    core(tool, "a selector that is not valid is an error, soon", {
      run: async (t) => {
        const start = Date.now();
        return { ...(await t.call(tool, { selector: "[[", ...(tool === "wait_for_element" && { timeout: 8000 }) })), ms: Date.now() - start };
      },
      expectsError: true,
      check: (r) => {
        ok(r.ms < 6000, `it took ${r.ms} ms`);
        match(String(r.error), /page gave no answer|not a valid selector|non-structured-clonable/);
      },
    });
  }
  core("scroll", "to the bottom", {
    args: { direction: "bottom", behavior: "instant" },
    check: (_, page) => eventually(() => page.eval("Math.round(scrollY + innerHeight - document.documentElement.scrollHeight)"), (gap) => gap >= -2, "not at the bottom"),
  });
  core("scroll", "an element into view", {
    args: { direction: "into_view", selector: "#bottom", behavior: "instant" },
    check: (_, page) => eventually(() => page.eval(`document.getElementById("bottom").getBoundingClientRect().top < innerHeight`), Boolean, "not in view"),
  });

  core("drag_and_drop", "html5: drops on the target", {
    args: { sourceSelector: "#drag", targetSelector: "#drop", mode: "html5" },
    check: async (_, page) => equal(await page.eval(`document.getElementById("drop").textContent`), "dropped"),
  });
  core("drag_and_drop", "mouse: moves an element by an offset", {
    args: { sourceSelector: "#handle", deltaX: 100, deltaY: 40, mode: "mouse" },
    check: async (_, page) => deepEqual(await page.eval(`[document.getElementById("handle").offsetLeft, document.getElementById("handle").offsetTop]`), [500, 340]),
    firefox: notInFirefox("drag_and_drop"),
  });

  // ── without a mode: whatever this browser has, and an effect only where there was one
  const drags = (name, args, check, more) => core("drag_and_drop", name, { page: "/drag", args: { ...args }, check, ...more });
  const state = (page) => page.eval("state()");
  const by = (selector, deltaX, deltaY = 0) => ({ sourceSelector: selector, deltaX, deltaY });
  const movedBy = (id, was, x, y) => async (r, page) => {
    deepEqual((await state(page))[id], [was[0] + x, was[1] + y]);
    deepEqual([r.json.effect, r.json.moved], [true, { dx: x, dy: y }], r.text);
  };
  drags("a title bar that follows pointer events", by("#titled", 60, 40), movedBy("titled", [20, 20], 60, 40));
  drags("a handle that follows mouse events, and listens for them only after the press", by("#late", 60, 40), movedBy("late", [260, 20], 60, 40));
  drags("an item of a list, not draggable itself", by("#item", 0, 40), movedBy("item", [0, 0], 0, 40));
  const functionsBack = async (page) => deepEqual((await page.eval("functions()")).same, [true, true, true], "not the browser's own functions again");
  for (const [where, path] of [["", "/drag"], [", on a page with a strict policy", "/drag-csp"]]) {
    drags(`a slider's thumb that captures the pointer${where}`, by("#thumb", 150), async (r, page, t) => {
      deepEqual([(await state(page)).thumb, r.json.effect], [150, true], r.text);
      equal((await page.eval("functions()")).during, t.browser === "firefox", "only a drag without a real pointer changes them");
      await functionsBack(page);
      equal(await page.eval("realId()"), "NotFoundError");
    }, { page: path });
  }
  drags("a slider in a shadow root that asks whether it has the pointer", { hostPath: ["#host"], sourceSelector: "#deep", deltaX: 150 }, async (r, page) => {
    const { deep, log } = await state(page);
    deepEqual([deep, log], [150, ["pointerdown mouse true", "gotpointercapture", "pointerup", "lostpointercapture"]], r.text);
    equal(r.json.effect, true, r.text);
    await functionsBack(page);
  });
  drags("a splitter that lets go of the pointer by itself", by("#split", 200), async (r, page) => {
    const { split, log } = await state(page);
    ok(split >= 80 && split < 130, `it is at ${split}`);
    deepEqual(log, ["pointerdown mouse true", "gotpointercapture", "lostpointercapture"], r.text);
    await functionsBack(page);
  });
  drags("a page that is left in the middle of the drag, and the next page has the browser's own functions", by("#thumb", 150), async (_, page, t) => {
    await eventually(() => page.eval("location.search.includes('left') && typeof functions === 'function'").catch(() => false), Boolean, "the page was not left");
    await functionsBack(page);
    equal((await t.must("drag_and_drop", by("#thumb", 150))).json.effect, true);
  }, {
    setup: (_, page) => page.eval("void leaveOnMove()"),
    run: async (t) => ({ ...(await t.call("drag_and_drop", by("#thumb", 150))), error: undefined }), // whether the drag ended is not known
  });
  drags("a function that the page itself replaces during the drag stays the page's", by("#thumb", 150), async (r, page) => {
    const { same, mine } = await page.eval("functions()");
    deepEqual([same, mine], [[true, true, false], true], r.text);
  }, { setup: (_, page) => page.eval("void replaceOne()") });
  drags("a draggable card drops on its target", { sourceSelector: "#card", targetSelector: "#slot" }, async (r, page) => {
    equal((await state(page)).slot, "dropped card");
    deepEqual([r.json.effect, r.json.hint], [true, undefined], r.text);
    ok(!/"target(Text|Changed)|fingerprint/.test(r.text), r.text);
  });
  drags("a page that does not listen: no effect, and the hint says what to do", by("#deaf", 60, 40), async (r, page) => {
    deepEqual((await state(page)).deaf, [20, 170]);
    equal(r.json.effect, false, r.text);
    ok(r.json.hint, r.text);
  });
  for (const mode of [undefined, "html5"]) {
    drags(`a card on a place that takes no drop${mode ? ", mode html5" : ""}: no effect`, { sourceSelector: "#card", targetSelector: "#shut", ...(mode && { mode }) }, (r) => {
      equal(r.json.effect, false, r.text);
      match(r.json.hint, /took no part/);
    });
  }
  drags("a place that cancels dragover and drop but takes nothing: no effect is claimed", { sourceSelector: "#card", targetSelector: "#guarded" }, (r) => {
    equal(r.json.effect, false, r.text);
    match(r.json.hint, /not certain/);
  });
  drags("requireEffect: an error where the page only allowed the drop", { sourceSelector: "#card", targetSelector: "#guarded", requireEffect: true }, (r) => match(String(r.error), /^NO_EFFECT: .*not certain/), { expectsError: true });
  // What a drop did to its target: [what, target, effect, ticking].
  const drops = [
    ["adds an item to its target", "#adds", true],
    ["on a target that is a clock and does nothing", "#clock", false, false],
    ["on a target that says something only while the card is over it", "#hovers", false],
    ["on a target that does not change, with a clock beside it", "#sends", false, false],
  ];
  const ticking = (words) => async (t, page) => void (words !== undefined && (await page.eval(`void tick(${words})`)));
  for (const [what, target, effect, words] of drops) {
    drags(`a drop ${what}: effect ${effect}`, { sourceSelector: "#card", targetSelector: target }, (r) => {
      equal(r.json.effect, effect, r.text);
      if (effect) equal(r.json.hint, undefined);
      else ok(r.json.hint, r.text);
    }, { setup: ticking(words) });
  }
  for (const into of ["normal", "shadow"]) {
    drags(`a drop on a web component that adds to its ${into} children: effect true`, { sourceSelector: "#card", targetSelector: "#part" }, (r) => equal(r.json.effect, true, r.text), { setup: (_, page) => page.eval(`void (window.dropInto = "${into}")`) });
  }
  // In a tab that shows, Chrome drags the card with a real pointer.
  const inFront = (name, target, check, more = {}) => drags(`in front: ${name}`, { sourceSelector: "#card", targetSelector: target, ...more.args }, async (r, page, t) => {
    if (t.browser === "chrome" && !more.expectsError) equal(r.json.path, "cdp-html5", r.text);
    await check(r, page, t);
  }, { setup: async (t, page) => { await toFront(t); await ticking(more.words)(t, page); }, browsers: more.browsers, expectsError: more.expectsError });
  inFront("a place that cancels dragover and drop but takes nothing: no effect is claimed", "#guarded", (r) => {
    deepEqual([r.json.success, r.json.effect], [true, false], r.text);
    match(r.json.hint, /not certain/);
  });
  inFront("requireEffect: an error where the page only allowed the drop", "#guarded", (r) => match(String(r.error), /^NO_EFFECT: .*not certain/), { args: { requireEffect: true }, expectsError: true });
  for (const [what, target, effect, words] of drops) inFront(`a drop ${what}: effect ${effect}`, target, (r) => equal(r.json.effect, effect, r.text), { words });
  // Told from the changes before the card gets there; a drag made by script is there too soon for that.
  inFront("a target that changes its words by itself and does nothing", "#clock", (r) => equal(r.json.effect, false, r.text), { words: true, browsers: ["chrome"] });
  inFront("a place that takes the card in: an effect", "#keeps", async (r, page) => {
    equal(await page.eval(`document.getElementById("card").parentElement.id`), "keeps");
    deepEqual([r.json.effect, r.json.hint], [true, undefined], r.text);
  });
  inFront("a drop that only sends a request: it is sent once, and the hint says to check", "#sends", (r, _, t) => {
    equal(t.requests("/api/save").filter((x) => x.url.includes("?drop")).length, 1);
    deepEqual([r.json.success, r.json.effect], [true, false], r.text);
    match(r.json.hint, /not certain.*before you repeat/);
  });
  drags("a link as a handle, whose own drag the page refuses: it follows the mouse", by("#grip", 60, 40), movedBy("grip", [420, 20], 60, 40));
  drags("a link as a handle, mode html5: the page refused the drag", { ...by("#grip", 60, 40), mode: "html5" }, async (r, page) => {
    deepEqual([(await state(page)).grip, r.json.effect, r.json.events.drop], [[420, 20], false, 0], r.text);
    match(r.json.hint, /refused/);
  });
  drags("requireEffect: an error where the page does nothing", { ...by("#deaf", 60, 40), requireEffect: true }, (r) => match(String(r.error), /^NO_EFFECT: /), { expectsError: true });
  drags("a native slider: moved, or an honest no effect with the way to set it", by("#range", 80), async (r, page, t) => {
    const { range } = await state(page);
    if (t.browser === "chrome") {
      ok(range > 50, `it is at ${range}`);
      return equal(r.json.effect, true, r.text);
    }
    deepEqual([range, r.json.effect], [0, false], r.text);
    match(r.json.hint, /add-ons cannot create trusted input.*fill_form/);
    await t.must("fill_form", { fields: [{ selector: "#range", value: "80" }] }); // what the hint says
    equal((await state(page)).range, 80);
  });
  for (const [what, id, args, at] of [["a title bar", "titled", by("#titled", 60, 40), [80, 60]], ["a slider that captures the pointer", "thumb", by("#thumb", 150), 150]]) {
    core("drag_and_drop", `${what} in a frame of another site`, {
      page: "/drag-frame",
      args: async (t) => {
        const { json } = await t.must("list_iframes");
        const { frameId, documentId } = (json.iframes || json.frames).find((f) => (f.url || f.src).includes("?framed"));
        return { frameId, documentId, ...args };
      },
      check: async (r, page) => {
        deepEqual((await page.eval("window.framed || null"))?.[id], at, r.text);
        equal(r.json.effect, true, r.text);
      },
    });
  }

  core("wait_for_element", "waits until it is visible", untilShown("wait_for_element", { selector: "#late", state: "visible", timeout: 6000 }));
  core("wait_for_text", "waits until it appears", untilShown("wait_for_text", { text: "Late text", timeout: 6000 }));
  core("wait_for_navigation", "returns when the page has loaded", {
    setup: async (t, page) => {
      await page.eval(`void (location.href = "/second?hold&" + location.search.slice(1))`);
      const status = async () => (await t.must("list_tabs", {})).json.tabs.find((x) => x.url.includes(t.key))?.status;
      await eventually(status, (now) => now === "loading", "the navigation did not start", 10000);
    },
    // The page is held back until the tool is already waiting for it.
    run: async (t) => {
      const [r] = await Promise.all([
        timed("wait_for_navigation", () => ({ timeout: 6000 }))(t),
        sleep(1000).then(() => t.session.site.release()),
      ]);
      return r;
    },
    cleanup: (t) => t.session.site.release(),
    check: async (r, page) => {
      equal(await page.eval("document.title"), "Second");
      await loadedFirst(r, page);
    },
  });

  core("extract_text", "reads visible text", { args: { selector: "#heading" }, check: (r) => match(r.text, /Hello Fixture/) });
  core("extract_data", "reads rows", {
    args: { selector: ".product", fields: { title: ".title", price: ".price" } },
    check: (r) => {
      const rows = r.json.data || r.json.items || r.json.results || r.json;
      deepEqual(rows.map((x) => [x.title, x.price]), [["Pen", "3"], ["Ink", "7"]]);
    },
  });
  core("query_elements", "finds every match", {
    args: { selector: ".product" },
    check: (r) => {
      match(r.text, /Pen/);
      match(r.text, /Ink/);
    },
  });
  core("get_html", "reads an element's HTML", { args: { selector: "#heading", outer: true }, check: (r) => match(r.text, /<h1[^>]*>Hello Fixture<\/h1>/) });
  core("get_dom_details", "describes a region", { args: { selector: "#name" }, check: (r) => match(r.text, /Name/) });
  core("get_bounding_box", "matches the page's own measure", {
    args: { selector: "#go" },
    check: async (r, page) => {
      const box = await page.eval(`(() => { const b = document.getElementById("go").getBoundingClientRect(); return [b.x, b.y, b.width, b.height]; })()`);
      [r.json.x, r.json.y, r.json.width, r.json.height].forEach((v, i) => ok(Math.abs(v - box[i]) <= 1, `${v} is not ${box[i]}`));
    },
  });
  core("get_computed_style", "resolves a property", { args: { selector: "#go", properties: ["color"] }, check: (r) => match(r.text, /rgb\(1, 2, 3\)/) });
  core("check_element_state", "reads a checkbox", {
    args: { selector: "#agree" },
    check: (r) => {
      equal(r.json.checked, true);
      equal(r.json.visible ?? r.json.isVisible, true);
    },
  });
  core("set_attribute", "sets and removes", {
    args: { selector: "#go", attribute: "data-x", value: "1" },
    check: async (_, page, t) => {
      equal(await page.eval(`document.getElementById("go").getAttribute("data-x")`), "1");
      await t.must("set_attribute", { selector: "#go", attribute: "data-x", value: null });
      equal(await page.eval(`document.getElementById("go").hasAttribute("data-x")`), false);
    },
  });

  // get_dom_state lists controls with the index that the *_by_index tools take.
  const indexOf = async (t, pattern) => {
    const { json, text } = await t.must("get_dom_state", {});
    const elements = json?.elements || [];
    const found = elements.find((e) => pattern.test(JSON.stringify(e)));
    const line = found ? found.index ?? found.i : Number(text.split("\n").find((l) => pattern.test(l))?.match(/\d+/)?.[0]);
    ok(Number.isInteger(line), `no index for ${pattern} in ${text.slice(0, 200)}`);
    return line;
  };
  core("get_dom_state", "lists controls", { check: (r) => match(r.text, /Go/) });
  core("click_by_index", "clicks the listed control", {
    args: async (t) => ({ index: await indexOf(t, /\bGo\b/) }),
    check: (_, page) => sawEvent(page, "click:go"),
  });
  core("type_by_index", "types into the listed control", {
    args: async (t) => ({ index: await indexOf(t, /Your name/), text: "Bob" }),
    check: async (_, page) => equal(await valueOf(page, "name"), "Bob"),
  });
  core("batch_actions", "runs every step in order", {
    args: { actions: [{ tool: "type_text", params: { selector: "#name", text: "Eve" } }, { tool: "click", params: { selector: "#go" } }] },
    check: async (_, page) => {
      equal(await valueOf(page, "name"), "Eve");
      await sawEvent(page, "click:go");
    },
  });
  core("batch_actions", "stops at the first failure", {
    args: { stopOnError: true, actions: [{ tool: "click", params: { selector: "#nothing-here" } }, { tool: "click", params: { selector: "#go" } }] },
    check: async (r, page) => {
      equal(r.json[0].step, 0);
      match(r.json[0].result.error, /#nothing-here/);
      equal(r.json[1].stopped, true);
      equal(r.json.length, 2);
      deepEqual((await events(page)).filter((e) => e.startsWith("click")), []);
    },
  });

  for (const [tool, args] of [
    ["evaluate_script", { script: `document.title = "from script"; return 40 + 2` }],
    ["execute_code", { code: `document.title = "from script"; return await Promise.resolve(42)` }],
    ["execute_async_script", { script: `document.title = "from script"; return await Promise.resolve(42)` }],
  ]) {
    core(tool, "runs in the page and returns a value", {
      args,
      check: async (r, page) => {
        match(r.text, /\b42\b/);
        equal(await page.eval("document.title"), "from script");
      },
    });
  }
  core("execute_code", "sees the page's own variables", { args: { code: "return typeof events + events.length" }, check: (r) => match(r.text, /object\d/) });

  core("webmcp_list_tools", "lists what the page registered", {
    page: "/webmcp",
    check: async (r, page) => {
      equal(await page.eval("registered"), true);
      deepEqual(r.json.tools.map((x) => x.name), ["add_item"]);
    },
  });
  core("webmcp_call_tool", "calls the page's tool", {
    page: "/webmcp",
    args: { name: "add_item", arguments: { count: 3 } },
    check: async (_, page) => equal(await page.eval("total.textContent"), "3"),
  });
}

// ─── frames ──────────────────────────────────────────────────
{
  const frames = inGroup("frames", { page: "/frames" });
  const told = (page, what) => eventually(() => page.eval("frameEvents.slice()"), (seen) => seen.includes(what), `the frame did not report "${what}"`);

  frames("list_iframes", "lists both frames", {
    check: (r) => {
      match(r.text, /child\?same/);
      match(r.text, /child\?cross/);
    },
  });
  for (const frame of ["same", "cross"]) {
    const where = `${frame}-origin`;
    const iframeSelector = `#${frame}`;
    frames("iframe_interact", `${where}: click`, { args: { iframeSelector, action: "click", selector: "#inner" }, check: (_, page) => told(page, `${frame} clicked`) });
    frames("iframe_interact", `${where}: type`, { args: { iframeSelector, action: "type", selector: "#field", value: "hey" }, check: (_, page) => told(page, `${frame} typed hey`) });
    frames("iframe_interact", `${where}: select_option`, { args: { iframeSelector, action: "select_option", selector: "#pick", value: "2" }, check: (_, page) => told(page, `${frame} picked 2`) });
    frames("iframe_interact", `${where}: extract_text`, { args: { iframeSelector, action: "extract_text", selector: "#where" }, check: (r) => match(r.text, new RegExp(`Inside ${frame}`)) });
  }
  // The schema offers both: `value`, and `text` as "text to type (type action)".
  frames("iframe_interact", "type takes its text as `text` too", {
    args: { iframeSelector: "#same", action: "type", selector: "#field", text: "hey" },
    check: (_, page) => told(page, "same typed hey"),
  });
  frames("iframe_interact", "type without a text is refused", {
    args: { iframeSelector: "#same", action: "type", selector: "#field" },
    expectsError: true,
    check: async (r, page) => {
      match(String(r.error), /needs value or text/);
      equal(await page.eval(`same.contentDocument.getElementById("field").value`), "");
    },
  });
  frames("iframe_interact", "a selector that is not valid is an error", {
    args: { iframeSelector: "#same", action: "click", selector: "[[" },
    expectsError: true,
    check: (r) => match(String(r.error), /iframe interaction failed: (?!Element not found)/),
  });
  frames("iframe_interact", "by frameId and documentId", {
    args: async (t) => {
      const { json } = await t.must("list_iframes");
      const frame = (json.iframes || json.frames).find((f) => (f.url || f.src).includes("?cross"));
      return { frameId: frame.frameId, ...(frame.documentId && { documentId: frame.documentId }), action: "click", selector: "#inner" };
    },
    check: (_, page) => told(page, "cross clicked"),
  });
  frames("click", "finds an element that is only in a frame", { args: { selector: "#only" }, check: (_, page) => told(page, "cross only clicked") });
  frames("click", "refuses a selector that two frames match", {
    args: { selector: "#inner" },
    expectsError: true,
    check: async (r, page) => {
      match(String(r.error), /Ambiguous/);
      deepEqual(await page.eval("frameEvents.slice()"), []);
    },
  });
  frames("deep_query", "finds elements in both frames", {
    args: { selector: "#inner" },
    check: (r) => equal((r.json.matches || r.json.results || r.json.elements).length, 2),
  });
}

// ─── fill_form: every kind of field, wherever it is ──────────
{
  const YES = "true / on / yes / 1 / checked";
  const places = {
    page: ["core", "fill_form", (fields) => ({ fields })],
    same: ["frames", "iframe_interact", (fields) => ({ iframeSelector: "#same", action: "fill_form", fields })],
    cross: ["frames", "iframe_interact", (fields) => ({ iframeSelector: "#cross", action: "fill_form", fields })],
    nested: ["frames", "iframe_interact", async (fields, t) => {
      const { json } = await t.must("list_iframes");
      return { frameId: (json.iframes || json.frames).find((f) => String(f.url || f.src).includes("?nested")).frameId, action: "fill_form", fields };
    }],
    shadow: ["shadow", "shadow_interact", (fields) => ({ piercingSelector: "#host >>> #shadow-tick", action: "fill_form", fields })],
  };
  const where = { page: "in the page", same: "same-site frame", cross: "cross-site frame", nested: "nested frame", shadow: "shadow root" };
  for (const [name, [group, tool, argsFor]] of Object.entries(places)) {
    const fill = async (t, values) => argsFor(Object.entries(values).map(([id, value]) => ({ selector: `#${name}-${id}`, value })), t);
    const ready = (_, page) => eventually(() => page.eval(`state("${name}")`), Boolean, "the fields did not come", 8000);
    const errors = (r) => Object.fromEntries(r.json.results.map((x) => [x.selector.slice(name.length + 2), x.error ?? null]));
    const inPlace = inGroup(group, { page: "/fields" });
    inPlace(tool, `fill_form, ${where[name]}: boxes, radios and the other kinds of field`, {
      setup: ready,
      args: (t) => fill(t, { tick: "true", on: "Off", right: "YES", ink: "ink", styled: "1", clear: "true", sw: "on", text: "Ada", framework: "Ada", date: "2026-12-31", number: "42", range: "7", colour: "#00FF00", list: "Blue" }),
      check: async (r, page) => {
        deepEqual(Object.values(errors(r)).filter(Boolean), []);
        const { boxes, sw, noticed, values } = await page.eval(`state("${name}")`);
        deepEqual([boxes, sw, noticed], [["tick", "right", "ink", "styled", "clear"], "true", "Ada"]);
        deepEqual(values, { text: "Ada", date: "2026-12-31", number: "42", range: "7", colour: "#00ff00", list: "b" });
        const told = await page.eval("told.slice()");
        const saw = (id) => told.filter((e) => e.startsWith(`${name} ${id} `)).map((e) => e.split(" ")[2]);
        for (const id of ["tick", "on", "ink"]) deepEqual(saw(id), ["click", "input", "change"], id);
        deepEqual(saw("right"), [], "a box that is right already is left alone");
      },
    });
    inPlace(tool, `fill_form, ${where[name]}: what cannot be set is an error of that field`, {
      setup: ready,
      args: (t) => fill(t, { off: "true", back: "true", tick: "maybe", pen: "false", date: "31.12.2026", number: "many", range: "99", colour: "green", file: "a.txt", list: "Grey", text: "still set" }),
      check: async (r, page) => {
        const said = errors(r);
        for (const [id, what] of Object.entries({ off: /disabled/, back: /put it back|did not take/, tick: new RegExp(YES), pen: /choose another/, date: /YYYY-MM-DD/, number: /number/, range: /0 to 10/, colour: /#rrggbb/, file: /upload_file/, list: /option/ })) match(String(said[id]), what, id);
        equal(said.text, null);
        const { boxes, values } = await page.eval(`state("${name}")`);
        deepEqual(boxes, ["on", "right", "pen"]);
        deepEqual(values, { text: "still set", date: "", number: "", range: "5", colour: "#000000", list: "r" });
      },
    });
    inPlace(tool, `fill_form, ${where[name]}: waits for fields that become ready, and for a box the page confirms later`, {
      setup: async (t, page) => {
        await ready(t, page);
        await page.eval(`slow("${name}")`);
        await sleep(100);
      },
      args: (t) => fill(t, { text: "Ada", number: "42", tick: "true" }),
      check: async (r, page) => {
        deepEqual(errors(r), { text: null, number: null, tick: null });
        const { boxes, values } = await page.eval(`state("${name}")`);
        deepEqual([values.text, values.number, boxes.includes("tick")], ["Ada", "42", true]);
      },
    });
    // The disabled box holds the call up for a second; in that time the page, or the frame, is replaced by one
    // with the same fields, as a login that times out is.
    inPlace(tool, `fill_form, ${where[name]}: what is left is not filled into another page that comes meanwhile`, {
      setup: ready,
      run: async (t, page) => {
        await page.eval(`slow("${name} leave")`);
        await sleep(100);
        return t.call(tool, await fill(t, { text: "Ada", off: "true", number: "4242" }));
      },
      check: async (r, page) => {
        const said = errors(r);
        equal(said.text, null, r.text);
        // The box is asked again and again whether it is ready; a page that goes in the middle of that
        // does not say whether it was.
        match(String(said.off), /^(not filled: the (page|frame) was left|It is not known whether this field was filled: the page was left)/, r.text);
        match(String(said.number), /^not filled: the (page|frame) was left/, r.text);
        const { values } = await eventually(() => page.eval(`state("${name}")`).catch(() => null), (now) => now && now.values.text !== "Ada", "the other page did not come", 8000);
        deepEqual([values.text, values.number], ["", ""], "a value went into the other page");
        const { boxes } = await page.eval(`state("${name}")`);
        ok(!boxes.includes("off"), "the box of the other page was ticked");
      },
    });
    inPlace(tool, `fill_form, ${where[name]}: a call that is cancelled fills nothing more`, {
      setup: ready,
      run: async (t) => {
        await t.call(tool, await fill(t, { text: "Ada", off: "true", number: "4242" }), { timeout: 900 }).then(() => assert.fail("the call was not cancelled"), () => {});
        await sleep(1500);
      },
      check: async (_, page) => {
        const { values } = await page.eval(`state("${name}")`);
        deepEqual([values.text, values.number], ["Ada", ""]);
      },
    });
    if (name === "page") continue;
    inPlace(tool, `type, ${where[name]}: a checkbox is an error that names fill_form`, {
      setup: ready,
      args: async (t) => {
        const { fields, piercingSelector, ...rest } = await fill(t, { tick: "true" });
        return { ...rest, action: "type", value: "true", ...(piercingSelector ? { piercingSelector } : { selector: `#${name}-tick` }) };
      },
      expectsError: true,
      check: (r) => match(String(r.error), /checkbox.*fill_form/),
    });
  }
  const page = inGroup("core", { page: "/fields" });
  page("type_text", "a checkbox is an error that names fill_form", { args: { selector: "#page-tick", text: "true" }, expectsError: true, check: (r) => match(String(r.error), /checkbox.*fill_form/) });
  // The moment between the look at the tab and the act is too short to be hit here on purpose:
  // tests/fill-fields.test.mjs has that one.
  page("fill_form", "a page that is just arriving is filled, whenever it comes", {
    run: async (t, page) => {
      const seen = [];
      for (let i = 0; i < 5; i++) {
        await t.must("navigate", { url: t.url("/basic") });
        await t.must("navigate", { url: t.url(`/fields?wait=${150 + i * 31}`), waitUntil: "none" });
        const r = await t.call("fill_form", { timeout: 5000, fields: [{ selector: "#page-text", value: "Ada" }, { selector: "#page-number", value: "42" }] });
        const there = await page.eval(`[document.getElementById("page-text")?.value, document.getElementById("page-number")?.value]`);
        seen.push([...r.json.results.map((x) => x.error || "filled"), ...there].join());
      }
      return seen;
    },
    check: (seen) => equal(seen.filter((one) => one !== "filled,filled,Ada,42").join("; "), ""),
  });
  const checks = (t, ...ids) => ({ workflow: { name: `boxes ${t.key}`, steps: ids.map((id) => ({ action: "check", value: true, locator: { css: `#page-${id}` } })) }, stepTimeoutMs: 5000 });
  const boxesOf = async (p) => (await p.eval(`state("page")`)).boxes;
  page("workflow_run", "check: waits for a box that is enabled, or confirmed by the page, a moment later", {
    setup: async (t, p) => {
      await eventually(() => p.eval(`state("page")`), Boolean, "the fields did not come", 8000);
      await p.eval(`slow("page")`);
    },
    args: (t) => checks(t, "off", "tick"),
    check: async (r, p) => {
      equal(r.json.status, "passed", r.text);
      deepEqual(await boxesOf(p), ["tick", "on", "right", "pen", "off"]);
    },
  });
  page("run_undo", "a run that chose a radio: the one chosen before is chosen again", {
    run: async (t, p) => {
      await eventually(() => p.eval(`state("page")`), Boolean, "the fields did not come", 8000);
      const { json } = await t.must("workflow_run", checks(t, "ink", "tick"));
      deepEqual(await boxesOf(p), ["tick", "on", "right", "ink"]);
      return t.call("run_undo", { runId: json.runId });
    },
    check: async (r, p) => {
      equal(r.json.undone, 2, r.text);
      deepEqual(await boxesOf(p), ["on", "right", "pen"]);
    },
  });
  page("run_undo", "puts boxes and radios of a script back", {
    run: async (t) => {
      await eventually(() => t.page(t.key).eval(`state("page")`), Boolean, "the fields did not come", 8000);
      const { json } = await t.must("run_code", { code: `return await autodom.fill_form({ fields: [{ selector: "#page-tick", value: "true" }, { selector: "#page-on", value: "false" }, { selector: "#page-ink", value: "true" }] });` });
      deepEqual((await t.page(t.key).eval(`state("page")`)).boxes, ["tick", "right", "ink"]);
      return t.call("run_undo", { runId: json.runId });
    },
    check: async (r, p) => {
      equal(r.json.results.filter((x) => x.type === "field" && x.status === "undone").length, 3, r.text);
      deepEqual((await p.eval(`state("page")`)).boxes, ["on", "right", "pen"]);
    },
  });
}

// ─── shadow ──────────────────────────────────────────────────
{
  const shadow = inGroup("shadow", { page: "/shadow" });
  shadow("list_shadow_roots", "lists open roots", { check: (r) => deepEqual(r.json.hosts.map((h) => h.selector), ["#host", "#inner-host"]) });
  shadow("shadow_interact", "clicks inside a root", { args: { piercingSelector: "#host >>> #deep", action: "click" }, check: (_, page) => sawEvent(page, "click:deep") });
  shadow("shadow_interact", "clicks inside a nested root", { args: { piercingSelector: "#host >>> #inner-host >>> #deeper", action: "click" }, check: (_, page) => sawEvent(page, "click:deeper") });
  shadow("shadow_interact", "types inside a root", {
    args: { piercingSelector: "#host >>> #deepfield", action: "type", value: "hey" },
    check: async (_, page) => equal(await page.eval("shadowState().value"), "hey"),
  });
  shadow("shadow_interact", "type without a text is refused", {
    args: { piercingSelector: "#host >>> #deepfield", action: "type" },
    expectsError: true,
    check: async (r, page) => {
      match(String(r.error), /needs value/);
      equal(await page.eval("shadowState().value"), "");
    },
  });
  shadow("shadow_interact", "a target that takes no text is an error", {
    args: { piercingSelector: "#host >>> #deep", action: "type", value: "hey" },
    expectsError: true,
    check: (r) => match(String(r.error), /Cannot type into <button>/),
  });
  shadow("shadow_interact", "fill_form: a field, editable content, and what takes no text", {
    setup: (_, page) => page.eval(`void document.getElementById("host").shadowRoot.append(...["rich", "box"].map((id) => Object.assign(document.createElement("div"), { id, textContent: "old", contentEditable: id === "rich" ? "true" : "inherit" })))`),
    args: { piercingSelector: "#host >>> #deepfield", action: "fill_form", fields: ["#deepfield", "#rich", "#box"].map((selector) => ({ selector, value: "new" })) },
    check: async (r, page) => {
      deepEqual(await page.eval(`["rich", "box"].map((id) => document.getElementById("host").shadowRoot.getElementById(id).textContent)`), ["new", "old"]);
      equal(await page.eval("shadowState().value"), "new");
      deepEqual(r.json.results.map((x) => x.success || x.error), [true, true, "Cannot type into <div>: it is not a text field"]);
    },
  });
  shadow("deep_query", "finds an element in a nested root", { args: { selector: "#deeper" }, check: (r) => match(r.text, /Nested button/) });
  shadow("click", "by a ref from the snapshot", {
    args: async (t) => {
      const { text } = await t.must("take_snapshot", {});
      const ref = /(@e\d+) button "Nested button/.exec(text)?.[1];
      ok(ref, `no ref for the nested button in: ${text}`);
      return { ref };
    },
    check: (_, page) => sawEvent(page, "click:deeper"),
  });
}

// ─── editable ────────────────────────────────────────────────
{
  const editable = inGroup("editable", { page: "/editable" });
  const text = (page, id) => page.eval(`document.getElementById("${id}").textContent`);
  editable("type_text", "contenteditable", { args: { selector: "#rich", text: "new words", clearFirst: true }, check: async (_, page) => equal((await text(page, "rich")).trim(), "new words") });
  editable("type_text", "contenteditable: appends without clearFirst", { args: { selector: "#rich", text: " more", clearFirst: false }, check: async (_, page) => match(await text(page, "rich"), /old.*more/s) });
  editable("type_text", "contenteditable=plaintext-only", { args: { selector: "#plain", text: "new", clearFirst: true }, check: async (_, page) => equal(await text(page, "plain"), "new") });
  editable("type_text", "textarea with line breaks", { args: { selector: "#area", text: "one\ntwo", clearFirst: true }, check: async (_, page) => equal(await valueOf(page, "area"), "one\ntwo") });
  editable("type_text", "field that listens for input events", { args: { selector: "#framework", text: "seen" }, check: async (_, page) => equal(await page.eval("window.frameworkValue"), "seen") });
  editable("fill_form", "contenteditable", { args: { fields: [{ selector: "#rich", value: "filled" }] }, check: async (_, page) => equal((await text(page, "rich")).trim(), "filled") });
  editable("iframe_interact", "designMode document", {
    args: { iframeSelector: "#design", action: "type", selector: "body", value: "typed" },
    check: async (_, page) => match(await page.eval(`document.getElementById("design").contentDocument.body.textContent`), /typed/),
  });
  editable("iframe_interact", "designMode document: in place of what is there", {
    args: { iframeSelector: "#design", action: "type", selector: "body", value: "typed", clearFirst: true },
    check: async (_, page) => equal(await page.eval(`document.getElementById("design").contentDocument.body.textContent`), "typed"),
  });
  editable("iframe_interact", "designMode document: fill_form", {
    args: { iframeSelector: "#design", action: "fill_form", fields: [{ selector: "body", value: "filled" }] },
    check: async (_, page) => equal(await page.eval(`document.getElementById("design").contentDocument.body.textContent`), "filled"),
  });
}

// ─── files ───────────────────────────────────────────────────
{
  const inFiles = inGroup("files", { page: "/files" });
  const RULES = JSON.stringify("autodom.approvalRules");
  const setRules = async (t, rules) => {
    t.undo(() => t.extension(`chrome.storage.local.remove(${RULES}).then(() => true)`));
    await t.extension(`chrome.storage.local.set({ [${RULES}]: ${JSON.stringify(rules)} }).then(() => true)`);
  };
  // Each upload asks the user, unless a rule of theirs names the tool.
  const files = (tool, name, test) =>
    inFiles(tool, name, tool !== "upload_file" ? test : { ...test, setup: async (t, page) => {
      await setRules(t, [{ match: "*", tier: "any", policy: "allow", tools: ["upload_file"] }]);
      await test.setup?.(t, page);
    } });
  // Uploads come from the user's folders or the system's temporary one, which is this for the server.
  const folder = (t) => join(t.home, "tmp");
  const write = (t, name, content) => {
    const file = join(folder(t), name);
    writeFileSync(file, content);
    return file;
  };
  const picked = (page, id) => eventually(() => page.eval(`picked.${id} || null`), Boolean, "the page got no file");
  files("upload_file", "gives the page the file's name and bytes", {
    args: (t) => ({ selector: "#one", files: [write(t, "note.txt", "hello ✓")] }),
    check: async (_, page) => deepEqual(await picked(page, "one"), [["note.txt", "text/plain", "hello ✓"]]),
  });
  files("upload_file", "several files", {
    args: (t) => ({ selector: "#many", files: [write(t, "a.csv", "a"), write(t, "b.csv", "b")] }),
    check: async (_, page) => deepEqual((await picked(page, "many")).map(([name, , body]) => [name, body]), [["a.csv", "a"], ["b.csv", "b"]]),
  });
  files("upload_file", "refuses two files for a single input", {
    args: (t) => ({ selector: "#one", files: [write(t, "a.csv", "a"), write(t, "b.csv", "b")] }),
    expectsError: true,
    check: async (r, page) => {
      match(String(r.error), /takes one file/);
      equal(await page.eval(`document.getElementById("one").files.length`), 0);
    },
  });
  files("upload_file", "a large file arrives whole, with one change event", {
    args: (t) => {
      const file = join(folder(t), "large.bin");
      writeFileSync(file, Buffer.alloc(19 * 1024 * 1024, "0123456789abcdefg"));
      return { selector: "#many", files: [file] };
    },
    check: async (_, page, t) => {
      const digest = await page.eval(`(document.getElementById("many").files[0] || new Blob()).arrayBuffer()
        .then((bytes) => crypto.subtle.digest("SHA-256", bytes)).then((d) => [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join(""))`);
      equal(digest, createHash("sha256").update(readFileSync(join(folder(t), "large.bin"))).digest("hex"));
      equal((await events(page)).filter((e) => e === "change:many").length, 1);
    },
  });
  files("upload_file", "on a strict-CSP page", {
    page: "/csp",
    setup: (_, page) => page.eval(`void document.body.append(Object.assign(document.createElement("input"), { type: "file", id: "cv" }))`),
    args: (t) => ({ selector: "#cv", files: [write(t, "cv.txt", "me")] }),
    check: async (_, page) => equal(await page.eval(`document.getElementById("cv").files[0]?.text()`), "me"),
  });
  // The agent does not wait for the upload before it submits.
  for (const [size, bytes] of [["small", 1024], ["large", 5_000_000]]) files("upload_file", `then a click on Submit, sent together: the form has the ${size} file`, {
    run: async (t) => {
      const file = join(folder(t), `${size}.bin`);
      writeFileSync(file, Buffer.alloc(bytes, "x"));
      const [uploaded] = await Promise.all([t.call("upload_file", { selector: "#cv", files: [file] }), t.must("click", { selector: "#submit" })]);
      return uploaded;
    },
    check: async (_, page) => deepEqual(await page.eval("window.submitted || null"), [[`${size}.bin`, bytes]]),
  });
  inFiles("upload_file", "asks the user, and gives the file once they approve it", {
    run: async (t, page) => {
      const { json, text } = await t.call("upload_file", { selector: "#one", files: [write(t, "asked.txt", "yes")] });
      ok(json?.confirmId, `it did not ask: ${text.slice(0, 200)}`);
      equal(await page.eval("picked.one || null"), null);
      match((await answerInPanel(t, json.confirmId)).params, /asked\.txt/);
      return t.call("confirm_action", { confirmId: json.confirmId });
    },
    check: async (_, page) => deepEqual(await picked(page, "one"), [["asked.txt", "text/plain", "yes"]]),
  });
  files("upload_file", "a rule that denies it is the answer, and the audit log says so", {
    setup: (t) => setRules(t, [{ match: "127.0.0.1", tier: "destructive", policy: "deny" }]),
    args: (t) => ({ selector: "#cv", files: [write(t, "denied.txt", "x")] }),
    expectsError: true,
    check: async (r, _, t) => {
      match(String(r.error), /^Blocked by your approval rule/);
      const audit = join(t.home, ".autodom", "audit");
      const last = await eventually(
        () => readdirSync(audit).flatMap((name) => readFileSync(join(audit, name), "utf8").trim().split("\n")).map((line) => JSON.parse(line)).filter((e) => e.tool === "upload_file").at(-1),
        (e) => e?.params.files[0].endsWith("denied.txt"),
        "the call is not in the audit log",
      );
      equal(last.decision, "blocked");
    },
    // The log has the tool, and nothing of the page or the file.
    incognito: {
      check: async (r, _, t) => {
        match(String(r.error), /^Blocked by your approval rule/);
        deepEqual(await auditKeys(t, "upload_file"), ["incognito", "tool", "ts"]);
      },
    },
  });
  for (const [name, path, reason] of [
    ["a path with no file", (t) => join(folder(t), "nowhere.txt"), /^Not uploaded: .*nowhere\.txt does not exist or cannot be read\.$/],
    ["a folder", (t) => {
      const dir = join(folder(t), "a folder");
      mkdirSync(dir, { recursive: true });
      return dir;
    }, /^Not uploaded: .* is not a file\.$/],
    ["more than 20 MB", (t) => {
      const file = write(t, "huge.bin", "");
      truncateSync(file, 21 * 1024 * 1024);
      return file;
    }, /^Upload failed: .*21.1 MB.*at most 20 MB$/],
  ]) files("upload_file", `refuses ${name}, with the reason`, {
    browsers: ["firefox"],
    args: (t) => ({ selector: "#many", files: [write(t, "fine.txt", "x"), path(t)] }),
    expectsError: true,
    check: async (r, page) => {
      match(String(r.error), reason);
      equal(await page.eval(`document.getElementById("many").files.length`), 0);
    },
  });
  files("wait_for_download", "reports the finished file", {
    run: async (t) => {
      const waiting = t.call("wait_for_download", { waitForComplete: true, timeout: 8000 });
      await sleep(300);
      await t.must("click", { selector: "#save" });
      return waiting;
    },
    check: (r, _, t) => {
      equal(r.json.state, "complete");
      const file = readdirSync(t.driver.downloads).find((name) => name.startsWith("report"));
      ok(file, "nothing in the download folder");
      equal(readFileSync(join(t.driver.downloads, file), "utf8"), "a,b\n1,2\n");
      ok(r.json.filename.includes("report"), r.json.filename);
    },
  });
  files("list_downloads", "lists it", {
    setup: async (t, page) => {
      const waiting = t.must("wait_for_download", { waitForComplete: true, timeout: 8000 });
      await sleep(300);
      // The user's click: a page may start only one download without one.
      await page.userClick("save");
      await waiting;
    },
    check: (r) => ok(r.json.downloads.some((d) => d.url.includes("/report.csv") && d.state === "complete"), r.text),
  });
}

// ─── tabs ────────────────────────────────────────────────────
{
  const tabs = inGroup("tabs", { page: "/basic" });
  const tabId = async (t, urlPart) => {
    const find = async () => (await t.must("list_tabs", { all: true })).json.tabs.find((x) => x.url.includes(urlPart));
    return (await eventually(find, Boolean, `no tab with ${urlPart}`)).id;
  };
  const titleNow = async (t) => (await t.call("get_page_info")).json?.title;
  const second = (t) => t.url("/second");

  tabs("open_new_tab", "opens and targets it, in the background", {
    args: (t) => ({ url: second(t) }),
    check: async (r, _, t) => {
      await eventually(() => titleNow(t), (title) => title === "Second", "the new tab is not the target");
      const { json } = await t.must("list_tabs", {});
      equal(json.tabs.find((x) => x.id === r.json.tabId).active, false);
    },
  });
  tabs("list_tabs", "lists AutoDOM's tabs", { check: (r, _, t) => ok(r.json.tabs.some((x) => x.url.includes(t.key))) });
  tabs("list_tabs", "all: also lists the user's tabs", {
    args: { all: true },
    check: (r) => ok(r.json.tabs.some((x) => x.autodomOwned === false), r.text),
  });
  tabs("switch_tab", "re-targets by id", {
    setup: (t) => t.must("open_new_tab", { url: second(t) }),
    args: async (t) => ({ tabId: await tabId(t, `/basic?${t.key}`) }),
    check: async (_, page, t) => {
      await t.must("click", { selector: "#go" });
      await sawEvent(t.page(`/basic?${t.key}`), "click:go");
    },
  });
  tabs("close_tab", "closes it", {
    setup: (t) => t.must("open_new_tab", { url: second(t) }),
    args: async (t) => ({ tabId: await tabId(t, `/second?${t.key}`) }),
    check: async (_, __, t) => {
      await eventually(() => t.page(`/second?${t.key}`).exists(), (there) => !there, "the tab is still open");
      equal(await t.page(`/basic?${t.key}`).exists(), true);
    },
  });
  const newTabFromUserClick = async (t, page) => {
    const waiting = t.call("wait_for_new_tab", { timeout: 4000 });
    await sleep(300);
    await page.userClick("blank");
    return waiting;
  };
  const isTheSecondPage = async (r, _, t) => {
    equal(r.json.newTab.id, await tabId(t, `/second?blank&${t.key}`));
    await eventually(() => titleNow(t), (title) => title === "Second", "the new tab is not the target");
  };
  tabs("wait_for_new_tab", "opened from AutoDOM's tab while it is in front", { setup: toFront, run: newTabFromUserClick, check: isTheSecondPage });
  // What the browser says of a tab: { active, windowId, type of its window }.
  const tabNow = (t, urlPart) =>
    t.extension(`chrome.tabs.query({}).then(async (all) => {
      const tab = all.find((x) => x.url.includes(${JSON.stringify(urlPart)}));
      return tab && { active: tab.active, windowId: tab.windowId, type: (await chrome.windows.get(tab.windowId)).type };
    })`);
  tabs("wait_for_new_tab", "opened from AutoDOM's tab in the background", {
    run: newTabFromUserClick,
    check: async (r, page, t) => {
      await isTheSecondPage(r, page, t);
      equal((await tabNow(t, `/second?blank&${t.key}`)).active, false, "it took the place of the user's tab");
    },
  });
  tabs("wait_for_new_tab", "opened by AutoDOM's own click while it waits", {
    page: "/basic",
    run: async (t) => {
      const waiting = t.call("wait_for_new_tab", { timeout: 4000 });
      await sleep(300);
      if (t.browser === "chrome") await t.must("click", { selector: "#blank" });
      else await t.page(t.key).userClick("blank"); // Firefox blocks what AutoDOM's click opens
      return waiting;
    },
    check: isTheSecondPage,
  });
  // Tabs of the user's: from their own page, with the browser's own means, and from
  // AutoDOM's page while they look at it.
  const theirs = async (t, urlPart) => {
    await eventually(() => t.page(urlPart).exists(), Boolean, `no page ${urlPart}`);
    t.undo(() => t.extension(`chrome.tabs.query({}).then((all) => chrome.tabs.remove(all.filter((x) => x.url.includes(${JSON.stringify(urlPart)})).map((x) => x.id)))`));
  };
  tabs("wait_for_new_tab", "tabs the user opens meanwhile are not taken for it", {
    run: async (t) => {
      await t.extension(`chrome.tabs.create({ url: ${JSON.stringify(t.url("/popups?user"))}, active: true }).then(() => 1)`);
      await theirs(t, `/popups?user&${t.key}`);
      await titled(t.page(`/popups?user&${t.key}`), "Popups");
      const waiting = t.call("wait_for_new_tab", { timeout: 3000 });
      await sleep(300);
      await t.page(`/popups?user&${t.key}`).userClick("tab");
      await theirs(t, `/second?opened&user&${t.key}`);
      await t.driver.openTab(t.url("/second?typed"));
      await theirs(t, `/second?typed&${t.key}`);
      return waiting;
    },
    expectsError: true,
    check: async (r, _, t) => {
      equal(r.json.error, "No new tab opened within 3000ms");
      await t.must("finish_session");
      for (const page of [`/popups?user&${t.key}`, `/second?opened&user&${t.key}`, `/second?typed&${t.key}`]) equal(await t.page(page).exists(), true, `${page} was closed`);
    },
  });
  tabs("finish_session", "leaves a tab the user may have opened from the page in front", {
    setup: async (t, page) => {
      await toFront(t);
      await newTabFromUserClick(t, page);
      await theirs(t, `/second?blank&${t.key}`);
      equal((await t.must("get_page_info")).json.title, "Second");
    },
    check: async (r, _, t) => {
      equal(r.json.leftOpen?.length, 1, r.text);
      equal(await t.page(`/basic?${t.key}`).exists(), false);
      equal(await t.page(`/second?blank&${t.key}`).exists(), true, "it was closed");
    },
  });
  tabs("finish_session", "leaves the tabs the user opened from AutoDOM's page, or beside it", {
    setup: async (t, page) => {
      await toFront(t);
      await sleep(1200); // AutoDOM is done with that page
      await page.userClick("blank");
      await theirs(t, `/second?blank&${t.key}`);
      await toFront(t);
      await t.driver.openTab(t.url("/second?typed"));
      await theirs(t, `/second?typed&${t.key}`);
    },
    check: async (_, __, t) => {
      equal(await t.page(`/basic?${t.key}`).exists(), false);
      for (const page of [`/second?blank&${t.key}`, `/second?typed&${t.key}`]) equal(await t.page(page).exists(), true, `${page} was closed`);
    },
  });
  // The popup blocker stops a page that opens a window without a user's click,
  // and AutoDOM's click is not one. The click must either open it or say so.
  const opensOrSaysBlocked = async (r, page, urlPart) => {
    const clicked = JSON.stringify(r.json);
    if (/popup_blocked/.test(clicked)) return match(clicked, urlPart);
    ok(await page.eval("Boolean(window.opened)"), `the window was blocked and the reply does not say so: ${clicked}`);
  };
  tabs("click", "window.open: opens a tab, or says it was blocked", {
    page: "/popups",
    args: { selector: "#tab" },
    check: (r, page) => opensOrSaysBlocked(r, page, /\/second\?opened/),
  });
  tabs("click", "target=_blank link: opens a tab, or says it was blocked", {
    args: { selector: "#blank" },
    check: async (r, _, t) => {
      if (/popup_blocked/.test(r.text)) return match(r.text, /\/second\?blank/);
      await eventually(() => t.page(`/second?blank&${t.key}`).exists(), Boolean, `no tab, and the reply does not say so: ${r.text.slice(0, 200)}`);
    },
  });
  // Clicks that open what they should, or nothing, and a page that is itself again.
  tabs("click", "no word of a blocked window when none was blocked", {
    browsers: ["chrome"], // Firefox blocks the link
    page: "/popups",
    run: async (t, page) => {
      await page.eval(`void document.body.insertAdjacentHTML("beforeend", '<button id="plain">Nothing</button><a id="link" target="_blank" rel="noopener" href="/second?link&${t.key}">Link</a><a id="stopped" target="_blank" href="/second?stopped">Handled</a>')`);
      await page.eval(`void (stopped.onclick = (e) => e.preventDefault())`);
      const replies = [];
      for (const id of ["plain", "stopped", "link"]) replies.push(await t.must("click", { selector: `#${id}` }));
      return { json: replies.map((r) => r.json), text: replies.map((r) => r.text).join("\n") };
    },
    check: async (r, _, t) => {
      equal(r.json.length, 3);
      equal(/popup_blocked/.test(r.text), false, r.text);
      equal(r.json[2].page_changes.new_tabs.length, 1, r.text);
      await eventually(() => t.page(`/second?link&${t.key}`).exists(), Boolean, "the link opened no tab");
      deepEqual(await t.page(`/popups?${t.key}`).eval(`[window.open.toString().replace(/\\s+/g, " "), Object.getOwnPropertyNames(window).filter((name) => /^[0-9a-f]{8}-/.test(name))]`), ["function open() { [native code] }", []]);
    },
  });
  tabs("click", "a page's own window.open that shows a box in the page is no blocked window", {
    page: "/popups",
    setup: (_, page) => page.eval(`void (window.open = function open() { document.body.append("In the page"); return null; }, window.mine = window.open)`),
    args: { selector: "#tab" },
    check: async (r, page) => {
      deepEqual(await page.eval(`[window.open === window.mine, document.body.innerText.includes("In the page")]`), [true, true]);
      equal(/popup_blocked|blocked a window/.test(r.text), false, r.text);
    },
  });
  const blockedAt = (reply, part) => ok(reply.json?.page_changes?.popup_blocked?.url.includes(part), reply.text);
  tabs("click", "a window that was blocked before the page went on is reported", {
    page: "/popups",
    setup: (_, page) => page.eval(`void (document.getElementById("tab").onclick = () => { window.open("/second?gone"); location.href = "/basic?next"; })`),
    args: { selector: "#tab" },
    check: (r) => {
      blockedAt(r, "/second?gone");
      ok(r.json.page_changes.navigation.to.includes("/basic?next"), r.text);
    },
  });
  tabs("click", "a link that was blocked before the page went on is reported", {
    browsers: ["firefox"], // Chrome lets it through
    page: "/popups",
    setup: (_, page) => page.eval(`void document.body.insertAdjacentHTML("beforeend", '<a id="both" target="_blank" href="/second?gone" onclick="location.href = \\'/basic?next\\'">Both</a>')`),
    args: { selector: "#both" },
    check: (r) => blockedAt(r, "/second?gone"),
  });
  tabs("handle_dialog", "a window that is blocked once a dialog was answered is in the reply", {
    page: "/popups",
    setup: async (t, page) => {
      await page.eval(`void (document.getElementById("tab").onclick = () => { if (confirm("Open it?") && confirm("Sure?")) window.open("/second?asked"); })`);
      const clicked = await t.must("click", { selector: "#tab" });
      equal(clicked.json.page_changes.dialog.message, "Open it?");
      const first = await t.must("handle_dialog", { action: "accept" });
      equal(first.json.page_changes?.popup_blocked, undefined);
      const { json } = await t.call("get_page_info"); // names the second one
      equal(json.dialog.message, "Sure?");
    },
    args: { action: "accept" },
    check: (r) => blockedAt(r, "/second?asked"),
  });
  for (const alias of ["browser_click", "browser_press_key"]) {
    tabs(alias, "a window that was blocked is reported", {
      page: "/popups",
      setup: (_, page) => page.eval(`void (document.getElementById("tab").onkeydown = () => window.open("/second?key"), document.getElementById("tab").focus())`),
      args: alias === "browser_click" ? { target: "#tab" } : { key: "a" },
      check: (r) => blockedAt(r, alias === "browser_click" ? "/second?opened" : "/second?key"),
    });
  }
  tabs("iframe_interact", "window.open in a frame that is blocked is reported", {
    page: "/frames",
    setup: (_, page) => page.eval(`void (document.getElementById("same").contentDocument.getElementById("inner").onclick = () => document.getElementById("same").contentWindow.open("/second?framed"))`),
    args: async (t) => {
      const { json } = await t.must("list_iframes");
      return { frameId: json.iframes.find((f) => f.url.includes("?same")).frameId, action: "click", selector: "#inner" };
    },
    check: (r) => match(r.json.page_changes.popup_blocked.url, /\/second\?framed$/),
  });
  tabs("click_at_coordinates", "trusted: the window opens where a click was blocked", {
    browsers: ["chrome"],
    page: "/popups",
    run: async (t, page) => {
      const blocked = await t.must("click", { selector: "#tab" });
      match(blocked.json.hint, /click_at_coordinates/);
      const [x, y] = await page.eval(`(({ x, y, width, height }) => [x + width / 2, y + height / 2])(document.getElementById("tab").getBoundingClientRect())`);
      return t.call("click_at_coordinates", { x, y, trusted: true });
    },
    check: async (r, _, t) => {
      equal(await t.page(`/popups?${t.key}`).eval("window.opened"), true);
      equal(/popup_blocked/.test(r.text), false, r.text);
    },
  });
  tabs("pin_tab", "targets a tab by id", {
    setup: (t) => t.must("open_new_tab", { url: second(t) }),
    args: async (t) => ({ tabId: await tabId(t, `/basic?${t.key}`) }),
    check: async (_, __, t) => equal(await titleNow(t), "Basic"),
  });
  tabs("get_pinned_tab", "names the target", { check: async (r, _, t) => equal(r.json.tabId, await tabId(t, t.key)) });
  tabs("get_pinned_tab", "after a navigation gives the new URL", { check: (r, _, t) => equal(r.json.url, t.url("/basic")) });
  tabs("get_pinned_tab", "after a click that led to another page gives its URL and title", {
    setup: async (t, page) => {
      await t.must("click", { selector: "#next" });
      await titled(page, "Second");
    },
    check: (r, _, t) => deepEqual([r.json.url, r.json.title], [t.url("/second"), "Second"]),
  });
  tabs("unpin_tab", "leaves no target", {
    check: async (_, page, t) => {
      const { json } = await t.call("get_pinned_tab");
      equal(json.pinned, false);
      const blind = await t.call("click", { selector: "#go" });
      ok(blind.error, "a click without a target should be refused");
      deepEqual(await events(page), []);
    },
  });
  tabs("finish_session", "closes AutoDOM's tabs and no other", {
    setup: (t) => t.must("open_new_tab", { url: second(t) }),
    check: async (_, __, t) => {
      await eventually(() => t.page(t.key).exists(), (there) => !there, "AutoDOM's tabs are still open");
      equal(await t.page("about:blank").exists(), true);
    },
    // There the user has another page open.
    incognito: {
      check: async (_, __, t) => {
        await eventually(() => t.page(t.key).exists(), (there) => !there, "AutoDOM's tabs are still open");
        equal(await t.page("private-window").exists(), true);
      },
    },
  });

  // Popup windows: one that AutoDOM did not open, and one its own page opens.
  const foreignPopup = async (t) => {
    const id = await t.extension(`chrome.windows.create({ type: "popup", url: ${JSON.stringify(t.url("/second?popup"))}, width: 320, height: 240 }).then((w) => w.id)`);
    await eventually(() => t.page(`/second?popup&${t.key}`).exists(), Boolean, "no popup opened");
    await eventually(() => tabNow(t, `/second?popup&${t.key}`), Boolean, "the browser does not name its page");
    return id;
  };
  const ownPopup = async (t, page) => {
    await page.userClick("open");
    await eventually(() => t.page(`/second?popup&${t.key}`).exists(), Boolean, "the user's click opened no popup");
    const { json } = await t.must("list_popups", { popupsOnly: true });
    return json.windows.find((w) => w.tabs.some((x) => x.url.includes(t.key)))?.windowId;
  };
  const closePopups = (t) => t.extension(`chrome.windows.getAll().then((all) => Promise.all(all.filter((w) => w.type === "popup").map((w) => chrome.windows.remove(w.id)))).then(() => 1)`);
  const popups = (tool, name, test) => tabs(tool, name, { page: "/popups", cleanup: closePopups, ...test });
  const onePopup = (r) => {
    equal(r.json.popupCount, 1);
    match(r.json.windows[0].tabs[0].url, /\/second\?popup/);
  };
  const waitingWhile = (open) => async (t, page) => {
    const waiting = t.call("wait_for_popup", { timeout: 4000 }, { timeout: 8000 });
    await sleep(300);
    await open(t, page);
    return waiting;
  };
  popups("wait_for_popup", "another page's popup", {
    run: waitingWhile(foreignPopup),
    expectsError: true,
    check: async (r, _, t) => {
      match(String(r.error), /No new popup\/window opened/);
      match(r.json.hint, /not from AutoDOM's page, so it was not switched to\. .*pin_tab/);
      equal(await titleNow(t), "Popups"); // later calls stay on AutoDOM's page
    },
  });
  popups("wait_for_popup", "a popup of AutoDOM's page", {
    run: waitingWhile(ownPopup),
    check: async (r, _, t) => {
      equal(r.json.window.type, "popup");
      equal(await titleNow(t), "Second"); // later calls work in it
    },
  });
  for (const [whose, open] of [["another page's popup", foreignPopup], ["a popup of AutoDOM's page", ownPopup]]) {
    popups("list_popups", whose, { setup: async (t, page) => void (await open(t, page)), args: { popupsOnly: true }, check: onePopup });
  }
  const windowOf = async (t, urlPart) => (await eventually(() => tabNow(t, urlPart), Boolean, `no tab with ${urlPart}`)).windowId;
  popups("switch_to_popup", "later calls act on the popup", {
    args: async (t, page) => (await ownPopup(t, page), { windowId: await windowOf(t, `/second?popup&${t.key}`) }),
    check: async (_, __, t) => {
      const { json, error } = await t.call("get_page_info");
      equal(error, undefined);
      equal(json.title, "Second");
      equal((await tabNow(t, `/second?popup&${t.key}`)).type, "popup");
    },
  });
  popups("switch_to_popup", "another page's popup is refused, and pin_tab is the way to it", {
    args: async (t) => ({ windowId: await foreignPopup(t) }),
    expectsError: true,
    check: async (r, _, t) => {
      match(String(r.error), /^TAB_IN_USE: window \d+ is the user's\. .*pin_tab \{tabId\}/);
      equal(await titleNow(t), "Popups");
      await t.must("pin_tab", { tabId: await tabId(t, `/second?popup&${t.key}`) });
      equal(await titleNow(t), "Second");
      equal((await tabNow(t, `/second?popup&${t.key}`)).type, "popup", "adopting it closed its window");
    },
  });
  popups("wait_for_popup", "answers within its time when nothing opens", {
    run: async (t) => {
      const started = Date.now();
      return { ...(await t.call("wait_for_popup", { timeout: 1000 })), ms: Date.now() - started };
    },
    expectsError: true,
    check: (r) => {
      equal(r.json.error, "No new popup/window opened within 1000ms");
      ok(r.ms >= 1000 && r.ms < 3000, `${r.ms} ms`);
    },
  });
  popups("finish_session", "closes AutoDOM's popup and leaves another page's", {
    setup: async (t, page) => {
      await ownPopup(t, page);
      await t.extension(`chrome.windows.create({ type: "popup", url: ${JSON.stringify(t.url("/basic?theirs"))}, width: 320, height: 240 }).then(() => 1)`);
      await theirs(t, `/basic?theirs&${t.key}`);
    },
    check: async (_, __, t) => {
      await eventually(() => t.page(`/second?popup&${t.key}`).exists(), (there) => !there, "the popup is still open");
      equal(await t.page(`/basic?theirs&${t.key}`).exists(), true);
    },
  });
  popups("close_popup", "closes AutoDOM's own popup", {
    args: async (t, page) => (await ownPopup(t, page), { windowId: await windowOf(t, `/second?popup&${t.key}`) }),
    check: (_, __, t) => eventually(() => t.page(`/second?popup&${t.key}`).exists(), (there) => !there, "the popup is still open"),
  });
  popups("close_popup", "another page's popup is refused and stays open", {
    args: async (t) => ({ windowId: await foreignPopup(t) }),
    expectsError: true,
    check: async (r, _, t) => {
      match(String(r.error), /^TAB_IN_USE: window \d+ is the user's\. .*pin_tab \{tabId\}/);
      await sleep(300);
      equal((await tabNow(t, `/second?popup&${t.key}`))?.type, "popup", "it was closed");
    },
  });
  popups("close_popup", "isolation off: the user's popup stays, by every tool", {
    alone: true, // a setting of the whole browser
    run: async (t) => {
      await t.extension("chrome.storage.local.set({ isolationEnabled: false }).then(() => 1)");
      await t.must("unpin_tab");
      const windowId = await foreignPopup(t); // in front, and no tab is chosen
      const theirTab = await tabId(t, `/second?popup&${t.key}`);
      for (const [tool, args] of [["close_popup", { windowId }], ["close_tab", { tabId: theirTab }], ["browser_tabs", { action: "close", tabId: theirTab }]]) {
        match(String((await t.call(tool, args)).error), /was not opened by AutoDOM's page, so it is protected.*pin_tab/, tool);
        equal((await tabNow(t, `/second?popup&${t.key}`))?.type, "popup", `${tool} closed it`);
      }
      return { json: {}, text: "" };
    },
    check: async (_, __, t) => equal(await t.page(`/second?popup&${t.key}`).exists(), true),
  });
  // Isolation off, on a site that may open windows, with its tab in front and chosen. A press
  // on "open" opens a popup, whoever presses.
  const inFrontWithoutIsolation = async (t) => {
    await t.extension("chrome.storage.local.set({ isolationEnabled: false }).then(() => 1)");
    await t.driver.allowPopups(new URL(t.url("/", "localhost")).origin);
    const page = t.page(`/popups?mine&${t.key}`);
    await t.extension(`chrome.tabs.create({ url: ${JSON.stringify(t.url("/popups?mine", "localhost"))}, active: true }).then(() => 1)`);
    await titled(page, "Popups");
    await page.eval(`void document.body.insertAdjacentHTML("beforeend", '<button id="save">Save</button><button id="plain">Plain</button>')`);
    await page.eval(`void (save.onclick = () => fetch("/api/item?wait=1500"))`);
    // Frames of every kind, in which the user could click as well.
    await page.eval(`void (window.framesLoaded = new Set(), document.addEventListener("load", (e) => e.target.localName === "iframe" && framesLoaded.add(e.target), true))`);
    await page.eval(`void document.body.insertAdjacentHTML("beforeend", '<iframe></iframe><iframe srcdoc="<p>x"></iframe><iframe sandbox src="/child?boxed"></iframe><iframe src="' + location.origin.replace("localhost", "127.0.0.1") + '/child?cross"></iframe>')`);
    await eventually(() => page.eval("framesLoaded.size"), (size) => size === 4, "the frames did not load");
    await t.must("pin_tab", { tabId: await tabId(t, `/popups?mine&${t.key}`) });
    return page;
  };
  const isOpen = (t) => t.page(`/second?popup&mine&${t.key}`).exists();
  const usersPress = {
    "while an action runs": async (t, page) => {
      const saving = t.must("click", { selector: "#save" });
      await sleep(500);
      await page.userPress("open");
      await saving;
    },
    "from a page that keeps the event to itself": async (t, page) => {
      await page.eval(`void (window.uses = [], ["pointerdown", "pointerup", "mousedown", "mouseup", "click"].forEach((type) => addEventListener(type, (e) => {
        if (!e.isTrusted || !e.target.closest?.("#open")) return;
        e.stopImmediatePropagation();
        if (type === "click") uses.push(navigator.userActivation.isActive), document.getElementById("open").onclick(), uses.push(navigator.userActivation.isActive);
      }, true)))`);
      // Before AutoDOM listens, as a page's own script is.
      // Busy for a moment too: Firefox may tell of the request only after the page is quiet.
      await page.eval(`void (save.onclick = () => (fetch("/api/item?wait=6000"), [...Array(15)].forEach((_, i) => setTimeout(() => (plain.textContent = i), i * 20))))`);
      let saved = false;
      const saving = t.must("click", { selector: "#save", observe: 8000 }).then(() => (saved = true));
      await sleep(500);
      await page.userPress("open");
      equal(saved, false, "the press came after the action");
      await saving;
      deepEqual(await page.eval("uses"), [true, false], "in use before it opens a window, and not after");
    },
    "right after an action": async (t, page) => {
      await t.must("click", { selector: "#plain" });
      await page.userPress("open");
    },
    "right before an action": async (t, page) => {
      await page.eval(`void (plain.onclick = () => setTimeout(() => document.getElementById("open").onclick(), 300))`);
      await page.userPress("save");
      await t.must("click", { selector: "#plain" });
    },
    "during wait_for_popup": async (t, page) => {
      const waiting = t.must("wait_for_popup", { timeout: 4000, switchTo: false }, { timeout: 8000 });
      await sleep(300);
      await page.userPress("open");
      await waiting;
    },
  };
  for (const [when, open] of Object.entries(usersPress)) {
    popups("close_popup", `isolation off: a popup the user opens ${when} stays`, {
      alone: true,
      page: undefined,
      run: async (t) => {
        await open(t, await inFrontWithoutIsolation(t));
        await eventually(() => isOpen(t), Boolean, "the press opened no popup");
        return t.call("close_popup", { windowId: await windowOf(t, `/second?popup&mine&${t.key}`) });
      },
      expectsError: true,
      check: async (r, _, t) => {
        match(String(r.error), when === "during wait_for_popup" ? /was not opened by AutoDOM's page, so it is protected/ : /may be the user's: they clicked or typed on that page/);
        await sleep(300);
        equal(await isOpen(t), true, "it was closed");
      },
    });
  }
  const itsOwn = {
    "AutoDOM's click opens": (t) => t.must("click", { selector: "#open" }),
    "AutoDOM's click opens while wait_for_popup waits": async (t) => {
      const waiting = t.must("wait_for_popup", { timeout: 4000, switchTo: false }, { timeout: 8000 });
      await sleep(300);
      await Promise.all([t.must("click", { selector: "#open" }), waiting]);
    },
    "AutoDOM's script opens": (t) => t.must("evaluate_script", { script: `document.getElementById("open").click(); return 1;` }),
    "AutoDOM's real click opens": async (t, page) => {
      const [x, y] = await page.eval(`(({ x, y, width, height }) => [x + width / 2, y + height / 2])(document.getElementById("open").getBoundingClientRect())`);
      await t.must("click_at_coordinates", { x: 200, y: 300, trusted: true }); // one that opens nothing
      await t.must("click_at_coordinates", { x, y, trusted: true });
    },
  };
  for (const [what, open] of Object.entries(itsOwn)) {
    popups("close_popup", `isolation off: a popup that ${what} is closed`, {
      alone: true,
      page: undefined,
      ...(/real/.test(what) && { browsers: ["chrome"] }), // Firefox has no real input for add-ons
      run: async (t) => {
        await open(t, await inFrontWithoutIsolation(t));
        await eventually(() => isOpen(t), Boolean, "it opened no popup");
        return t.call("close_popup", { windowId: await windowOf(t, `/second?popup&mine&${t.key}`) });
      },
      check: async (r, _, t) => {
        equal(typeof r.json.closedWindowId, "number", r.text);
        await eventually(() => isOpen(t), (there) => !there, "it is still open");
      },
    });
  }
  popups("close_popup", "a popup the user lent goes back to them and stays open", {
    args: async (t) => {
      const windowId = await foreignPopup(t);
      await t.must("pin_tab", { tabId: await tabId(t, `/second?popup&${t.key}`) });
      return { windowId };
    },
    check: async (r, _, t) => {
      equal(r.json.released, true, r.text);
      match(r.json.note, /was not closed/);
      await sleep(300);
      equal((await tabNow(t, `/second?popup&${t.key}`))?.type, "popup", "it was closed");
      equal((await t.must("list_tabs", { all: true })).json.tabs.find((x) => x.url.includes(`/second?popup&${t.key}`)).autodomAdopted, false);
    },
  });
  popups("close_tab", "closes AutoDOM's popup with its window, and leaves no blank tab", {
    setup: ownPopup,
    args: async (t) => {
      t.before = await t.extension("chrome.tabs.query({}).then((all) => all.length)");
      return { tabId: await tabId(t, `/second?popup&${t.key}`) };
    },
    check: async (_, __, t) => {
      await eventually(() => t.page(`/second?popup&${t.key}`).exists(), (there) => !there, "the popup is still open");
      equal(await t.extension("chrome.tabs.query({}).then((all) => all.length)"), t.before - 1);
    },
  });
  popups("click", "window.open with a size: opens a popup, or says it was blocked", {
    args: { selector: "#open" },
    check: (r, page) => opensOrSaysBlocked(r, page, /\/second\?popup/),
  });
}

// ─── dialogs ─────────────────────────────────────────────────
{
  const dialogs = inGroup("dialogs", { page: "/dialogs", timeout: 8000, alone: true });
  const answers = (page) => eventually(() => page.eval("answers.slice()"), (a) => a.length, "the page got no answer");
  // The click must come back while the dialog is still open, and say so.
  const openWith = (selector) => async (t) => {
    const r = await t.must("click", { selector }, { timeout: 8000 });
    match(JSON.stringify(r.json), /"dialog"/);
  };
  for (const [name, selector, args, expected] of [
    ["accepts alert", "#alert", { action: "accept" }, "alert done"],
    ["accepts confirm", "#confirm", { action: "accept" }, "confirm true"],
    ["dismisses confirm", "#confirm", { action: "dismiss" }, "confirm false"],
    ["answers prompt", "#prompt", { action: "accept", promptText: "Ada" }, "prompt Ada"],
    ["dismisses prompt", "#prompt", { action: "dismiss" }, "prompt null"],
  ]) {
    dialogs("handle_dialog", name, { setup: openWith(selector), args, check: async (_, page) => deepEqual(await answers(page), [expected]) });
  }
  dialogs("handle_dialog", "other tools say a dialog is open", {
    setup: openWith("#confirm"),
    run: async (t) => {
      const blocked = await t.call("get_page_info", {}, { timeout: 8000 });
      const answered = await t.must("handle_dialog", { action: "accept" });
      return { ...answered, blocked };
    },
    check: async (r, page) => {
      equal(r.blocked.error, "DIALOG_OPEN");
      deepEqual(await answers(page), ["confirm true"]);
    },
  });
  dialogs("handle_dialog", "answers a dialog opened while the page loads", {
    page: undefined,
    setup: async (t) => {
      await t.must("navigate", { url: t.url("/basic") });
      await t.call("navigate", { url: t.url("/dialog-on-load"), waitUntil: "none" }, { timeout: 8000 });
      await sleep(500);
    },
    args: { action: "accept" },
    check: async (_, __, t) => deepEqual(await answers(t.page("/dialog-on-load")), ["confirm true"]),
  });
  dialogs("handle_dialog", "on a strict-CSP page", {
    page: "/csp",
    setup: openWith("#ask"),
    args: { action: "accept" },
    check: (_, page) => eventually(() => page.eval("window.answer ?? null"), (a) => a === true, "the page got no answer"),
  });
  dialogs("handle_dialog", "after a console capture was stopped", {
    setup: async (t, page) => {
      await t.must("click", { selector: "#after" }); // from here on AutoDOM watches this tab for dialogs
      await t.must("get_console_logs", {});
      await t.must("get_console_logs", { stop: true });
      await openWith("#confirm")(t, page);
    },
    args: { action: "accept" },
    check: async (_, page) => deepEqual(await answers(page), ["confirm true"]),
  });
  dialogs("browser_handle_dialog", "does what the tool behind it does", {
    setup: openWith("#confirm"),
    args: { accept: true },
    check: async (_, page) => deepEqual(await answers(page), ["confirm true"]),
  });
  for (const actions of [true, false]) {
    dialogs("har_stop", `while a dialog is open${actions ? "" : ", without the user's actions"}: the HAR comes back, and the dialog can be answered`, {
      browsers: ["chrome"], // what holds it up is Chromium's protocol
      setup: async (t, page) => {
        await t.must("har_start", { actions });
        await page.eval(`fetch("/api/item?before").then((r) => r.text())`);
        await openWith("#confirm")(t);
      },
      args: (t) => ({ path: join(t.dir, "dialog.har"), overwrite: true }),
      check: async (r, page, t) => {
        ok(JSON.parse(readFileSync(join(t.dir, "dialog.har"), "utf8")).log.entries.some((e) => e.request.url.includes("/api/item?before")), "the request is not in the file");
        await t.must("handle_dialog", { action: "accept" });
        deepEqual(await answers(page), ["confirm true"]);
      },
    });
  }
  // The agent knows of "sure?". By the time it answers, another question is open.
  // Somebody else opens another page in that tab, which asks a question of its own.
  const movedOn = async (t, id) => {
    await t.extension(`chrome.tabs.update(${id}, { url: ${JSON.stringify(t.url("/dialog-on-load?moved"))} }).then(() => true)`);
    await sleep(1000);
  };
  dialogs("handle_dialog", "the user has opened a page with another question in the tab: it is theirs, and not answered", {
    setup: async (t) => {
      await openWith("#confirm")(t);
      const { json } = await t.must("list_tabs", {});
      await movedOn(t, json.tabs.find((x) => x.url.includes(t.key)).id);
    },
    args: { action: "accept" },
    expectsError: true,
    check: async (r, _, t) => {
      match(String(r.error), /^TAB_NAVIGATED: tab \d+ now shows a page the user opened .*dialog-on-load/);
      equal(r.json.theirs, true);
      match(String((await t.call("handle_dialog", { action: "accept" })).error), /^NO_AUTODOM_TAB/);
      ok(await t.extension(`chrome.tabs.query({}).then((all) => all.some((x) => x.url.includes("dialog-on-load?moved")))`), "it was closed");
    },
  });
  dialogs("handle_dialog", "a lent tab has moved to a page with another question: that one is named, not answered", {
    browsers: ["chrome"], // in Firefox the dialogs of a lent tab are the user's
    page: undefined,
    setup: async (t) => {
      const id = await t.extension(`chrome.tabs.create({ url: ${JSON.stringify(t.url("/dialogs"))}, active: false }).then((tab) => tab.id)`);
      await eventually(() => t.page(t.key).eval("document.readyState").catch(() => ""), (now) => now === "complete", "the page did not load");
      await t.must("pin_tab", { tabId: id });
      await t.must("get_console_logs", {}); // so AutoDOM hears of the dialogs of a tab that is not its own
      await openWith("#confirm")(t);
      await movedOn(t, id);
    },
    run: async (t) => {
      const told = await t.call("handle_dialog", { action: "accept" });
      const refused = await t.call("handle_dialog", { action: "accept" });
      return { ...(await t.must("handle_dialog", { action: "dismiss" })), told, refused };
    },
    check: async (r, _, t) => {
      match(String(r.told.error), /^TAB_NAVIGATED: something other than this session changed the page/);
      equal(r.refused.error, 'The dialog that was reported is no longer open. Nothing was answered. Another one is open: confirm "early?".');
      equal(r.json.dialog.message, "early?");
      deepEqual(await answers(t.page("dialog-on-load?moved")), ["confirm false"]);
    },
  });
  dialogs("handle_dialog", "after an answer, a question that no reply has named is not answered blindly", {
    setup: async (t) => {
      await openWith("#alert")(t);
      await t.must("handle_dialog", { action: "accept" });
      equal((await t.call("handle_dialog", { action: "accept" })).error, "Nothing was answered. No other dialog is open.");
    },
    run: async (t) => {
      // Not observed, so its reply says nothing of the dialog and comes only after it.
      const clicking = t.call("click", { selector: "#confirm", observe: false }, { timeout: 12000 });
      await sleep(700);
      const refused = await t.call("handle_dialog", { action: "accept" });
      const answered = await t.must("handle_dialog", { action: "dismiss" });
      await clicking;
      return { ...answered, refused };
    },
    check: async (r, page) => {
      match(String(r.refused.error), /^Nothing was answered\. A dialog is open that has not been reported yet: confirm "sure\?"\. Call handle_dialog again to answer it\.$/);
      equal(r.json.dialog.message, "sure?");
      deepEqual(await eventually(() => page.eval("answers.slice()"), (a) => a.length === 2, "the page got no answer"), ["alert done", "confirm false"]);
    },
  });
  dialogs("handle_dialog", "a question that opens after its click has replied, and after an answered one: called not reported yet", {
    page: "/dialogs-late",
    setup: async (t) => {
      await openWith("#alert")(t);
      await t.must("handle_dialog", { action: "accept" });
      const { json } = await t.must("click", { selector: "#after", observe: false }); // a busy machine waits long enough to see it
      equal(json.page_changes?.dialog, undefined);
      await sleep(2000); // a hidden tab holds timers back for up to a second
    },
    run: async (t) => {
      const refused = await t.call("handle_dialog", { action: "accept" });
      return { ...(await t.must("handle_dialog", { action: "accept" })), refused };
    },
    check: async (r, page) => {
      equal(r.refused.error, 'Nothing was answered. A dialog is open that has not been reported yet: confirm "after?". Call handle_dialog again to answer it.');
      deepEqual(await eventually(() => page.eval("answers.slice()"), (a) => a.length === 2, "the page got no answer"), ["alert done", "after true"]);
    },
  });
  for (const [tool, args] of [
    ["batch_actions", { actions: [{ tool: "click", params: { selector: "#confirm" } }, { tool: "handle_dialog", params: { action: "accept" } }] }],
    ["run_code", { code: `await autodom.click({ selector: "#confirm" });
      let other; try { other = await autodom.click({ selector: "#after" }); } catch (e) { other = e.message; }
      if (!String(other).includes("DIALOG_OPEN")) throw new Error("the other click said " + JSON.stringify(other));
      return await autodom.handle_dialog({ action: "accept" });` }],
  ]) {
    dialogs(tool, "a click that opens a dialog and its answer, also after an earlier one", {
      setup: async (t) => {
        await openWith("#alert")(t);
        await t.must("handle_dialog", { action: "accept" });
      },
      args,
      check: async (_, page) => deepEqual(await eventually(() => page.eval("answers.slice()"), (a) => a.length === 2, "the page got no answer"), ["alert done", "confirm true"]),
    });
  }
  dialogs("run_undo", "puts back the text of a field that asked when it changed", {
    page: "/dialogs-late",
    args: async (t, page) => {
      const { json } = await t.must("run_code", { code: `await autodom.type_text({ selector: "#asks", text: "new", clearFirst: true }); return await autodom.handle_dialog({ action: "accept" });` });
      deepEqual(await answers(page), ["asks true"]);
      equal(await valueOf(page, "asks"), "new");
      return { runId: json.runId };
    },
    check: async (_, page) => equal(await valueOf(page, "asks"), "before"),
  });
  // "hello alert" was named and answered. What comes next, the agent has not heard of.
  const unheard = (name, page, open, question) =>
    dialogs("handle_dialog", name, {
      page,
      setup: async (t) => {
        await openWith("#alert")(t);
        await t.must("handle_dialog", { action: "accept" });
        await open(t).then(() => assert.fail("the call was not given up"), () => {});
      },
      run: async (t) => {
        await sleep(1500);
        const refused = await t.call("handle_dialog", { action: "accept" });
        return { ...(await t.must("handle_dialog", { action: "dismiss" })), refused };
      },
      check: async (r, page) => {
        equal(r.refused.error, `Nothing was answered. A dialog is open that has not been reported yet: confirm "${question}". Call handle_dialog again to answer it.`);
        deepEqual(await eventually(() => page.eval("answers.slice()"), (a) => a.length === 2, "the page got no answer"), ["alert done", `${question.replace("?", "").replace("sure", "confirm")} false`]);
      },
    });
  unheard("a question that opens after its click was given up is not answered blindly", "/dialogs-late", (t) => t.call("click", { selector: "#slow" }, { timeout: 700 }), "slow?");
  unheard("a question in a script that was given up is not answered blindly", "/dialogs", (t) => t.call("run_code", { code: `await autodom.click({ selector: "#confirm" }); await sleep(20000);` }, { timeout: 2000 }), "sure?");
  dialogs("run_code", "a dialog that the script keeps to itself is named in the reply", {
    setup: async (t) => {
      await openWith("#alert")(t);
      await t.must("handle_dialog", { action: "accept" });
    },
    run: async (t) => {
      const told = await t.call("run_code", { code: `await autodom.click({ selector: "#confirm" }); return "done";` });
      return { ...(await t.must("handle_dialog", { action: "accept" })), told };
    },
    check: async (r, page) => {
      match(r.told.text, /"result":"done".*\n.*"message":"sure\?"/s);
      deepEqual(await eventually(() => page.eval("answers.slice()"), (a) => a.length === 2, "the page got no answer"), ["alert done", "confirm true"]);
    },
  });
  const ownTab = async (t) => (await t.must("list_tabs", {})).json.tabs.find((x) => x.url.includes(t.key)).id;
  for (const [name, rest, meanwhile] of [
    ["the tab was closed", (id) => `await autodom.close_tab({ tabId: ${id} }); return "done";`],
    ["the page was left", () => `await sleep(2000); return "done";`, (t, id) => t.extension(`chrome.tabs.update(${id}, { url: ${JSON.stringify(t.url("/basic?left"))} }).then(() => true)`)],
    ["the script returns the click's result as text", () => `return JSON.stringify(r);`],
  ]) {
    dialogs("run_code", `no note about a dialog when ${name}`, {
      run: async (t) => {
        const id = await ownTab(t);
        const running = t.call("run_code", { code: `const r = await autodom.click({ selector: "#confirm" }); if (r.interrupted !== "dialog") throw new Error("no dialog"); ${rest(id)}` });
        if (meanwhile) await sleep(1000).then(() => meanwhile(t, id));
        return running;
      },
      check: (r) => {
        match(r.raw.content[0].text, /^\{"ok":true.*"calls":\["click/);
        deepEqual(r.raw.content.slice(1), []);
      },
    });
  }
  dialogs("run_code", "a question that the page asks by itself after an answered one: the reply names it, and it can be answered", {
    page: "/dialogs-late",
    run: async (t) => {
      const told = await t.call("run_code", { code: `await autodom.click({ selector: "#alert" }); await autodom.handle_dialog({ action: "accept" });
        await autodom.click({ selector: "#after", observe: false }); await sleep(2000); return "done";` });
      return { ...(await t.must("handle_dialog", { action: "accept" })), told };
    },
    check: async (r, page) => {
      deepEqual(r.told.raw.content.slice(1).map((c) => c.text), [`This native dialog opened and was not answered: {"type":"confirm","message":"after?"}\n${PAGE_NOTE}`]);
      deepEqual(await eventually(() => page.eval("answers.slice()"), (a) => a.length === 2, "the page got no answer"), ["alert done", "after true"]);
    },
  });
  dialogs("run_code", "a script that returns only the words of the open question: the reply names it", {
    args: { code: `const r = await autodom.click({ selector: "#confirm" }); return r.page_changes.dialog.message;` },
    check: (r) => {
      equal(JSON.parse(r.raw.content[0].text).result, "sure?");
      equal(r.raw.content[1]?.text, `This native dialog opened and was not answered: {"type":"confirm","message":"sure?"}\n${PAGE_NOTE}`);
    },
  });
  // Attached for the console, but not listening for dialogs: Chromium then answers for no dialog at all.
  dialogs("handle_dialog", "a dialog from before AutoDOM watched the tab: a clear error, no hang", {
    browsers: ["chrome"],
    page: undefined,
    setup: async (t) => {
      const tabId = await t.extension(`(async () => {
        const { id: tabId } = await chrome.tabs.create({ url: ${JSON.stringify(t.url("/dialogs"))}, active: false });
        while ((await chrome.tabs.get(tabId)).status !== "complete") await new Promise((r) => setTimeout(r, 50));
        return tabId;
      })()`);
      await t.must("pin_tab", { tabId });
      match((await t.must("get_console_logs", {})).text, /via cdp/);
      await t.extension(`(chrome.scripting.executeScript({ target: { tabId: ${tabId} }, func: () => document.getElementById("confirm").click() }).catch(() => {}), new Promise((r) => setTimeout(r, 500, true)))`);
    },
    args: { action: "accept" },
    expectsError: true,
    check: (r) => match(String(r.error), /not by a dialog AutoDOM can answer.*Only the user can answer/),
  });
  // The same, before the first command of a capture. In a session that has just begun a busy page
  // is as silent as a blocked one, so the limit is that of Chrome's own "page unresponsive": 15 s.
  for (const [tool, args] of [["get_console_logs", {}], ["har_start", {}]]) {
    const timedCall = (toolArgs) => async (t) => {
      const start = Date.now();
      return { ...(await t.call(tool, toolArgs, { timeout: 25000 })), took: Date.now() - start };
    };
    dialogs(tool, "a dialog from before AutoDOM watched the tab: a clear error, soon", {
      browsers: ["chrome"],
      page: undefined,
      setup: async (t) => {
        await t.must("pin_tab", {
          tabId: await t.extension(`(async () => {
            const { id: tabId } = await chrome.tabs.create({ url: ${JSON.stringify(t.url("/dialogs"))}, active: false });
            while ((await chrome.tabs.get(tabId)).status !== "complete") await new Promise((r) => setTimeout(r, 50));
            await chrome.debugger.attach({ tabId }, "1.3");
            chrome.scripting.executeScript({ target: { tabId }, func: () => document.getElementById("confirm").click() }).catch(() => {});
            return new Promise((r) => setTimeout(r, 500, tabId));
          })()`),
        });
      },
      run: timedCall(args),
      expectsError: true,
      check: (r) => {
        equal(r.error, "PAGE_BLOCKED");
        match(r.json.hint, /only the user can answer/);
        ok(r.took < 20000, `it took ${r.took} ms`);
      },
    });
    dialogs(tool, "a page that runs a script for long is waited for", {
      browsers: ["chrome"],
      page: undefined,
      setup: async (t) => {
        await t.must("pin_tab", { tabId: await t.extension(`chrome.tabs.create({ url: ${JSON.stringify(t.url("/busy"))}, active: false }).then((x) => new Promise((r) => setTimeout(r, 1000, x.id)))`) });
        await t.page(t.key).eval("spin(7000)");
      },
      run: timedCall(args),
      check: (r) => ok(r.took > 5000, `it did not wait: ${r.took} ms`),
      cleanup: (t) => t.call("har_stop", { path: join(t.dir, "busy.har"), overwrite: true }),
    });
  }
  dialogs("har_start", "a dialog that opened after the console was captured: a clear error within seconds", {
    browsers: ["chrome"],
    page: undefined,
    setup: async (t) => {
      const tabId = await t.extension(`chrome.tabs.create({ url: ${JSON.stringify(t.url("/dialogs"))}, active: false }).then((x) => new Promise((r) => setTimeout(r, 1000, x.id)))`);
      await t.must("pin_tab", { tabId });
      await t.must("get_console_logs", {});
      await t.extension(`(chrome.scripting.executeScript({ target: { tabId: ${tabId} }, func: () => document.getElementById("confirm").click() }).catch(() => {}), new Promise((r) => setTimeout(r, 500, true)))`);
    },
    args: {},
    timeout: 9000,
    expectsError: true,
    check: (r) => equal(r.error, "PAGE_BLOCKED"),
  });
  // Chrome closes the first with Cancel and then lets no program answer the second.
  dialogs("handle_dialog", "two frames ask at the same time: a clear error, no hang, and the tab works again after", {
    browsers: ["chrome"], // Firefox shows and answers both, see "two frames ask at once" below
    page: "/dialog-frames",
    setup: async (_, page) => {
      await sleep(300);
      await page.eval(`void ["cross", "same"].forEach((id) => document.getElementById(id).contentWindow.postMessage(1, "*"))`);
      await sleep(700);
    },
    args: { action: "accept" },
    expectsError: true,
    check: async (r, _, t) => {
      match(String(r.error), /Only the user can answer it \(another frame had asked "in the frame /);
      const start = Date.now();
      const { json: info } = await t.call("get_page_info", {});
      equal(info.error, "DIALOG_OPEN");
      ok(Date.now() - start < 3000, "the next tool waited");
      // Leaving the page closes it, as an answer of the user's would.
      const { json } = await t.must("list_tabs", {});
      const { id } = json.tabs.find((x) => x.url.includes(t.key));
      await t.extension(`chrome.tabs.update(${id}, { url: ${JSON.stringify(t.url("/second"))} }).then(() => true)`);
      // It is the user's tab then; they lend it.
      await eventually(() => t.call("pin_tab", { tabId: id }), (reply) => reply.json?.adopted === true, "the tab did not go to the user");
      await eventually(async () => (await t.call("get_page_info", {})).json.title, (title) => title === "Second", "the tab is still taken for blocked");
    },
  });
  dialogs("handle_dialog", "says so when no dialog is open", { args: { action: "accept" }, expectsError: true, check: (r) => match(String(r.error), /no dialog/i) });
  dialogs("handle_dialog", "accepts prompt with its default", {
    setup: openWith("#prompt"),
    args: { action: "accept" },
    check: async (_, page) => deepEqual(await answers(page), ["prompt nobody"]),
  });
  for (const frame of ["same", "cross"]) {
    dialogs("handle_dialog", `in a frame, ${frame} origin`, {
      page: "/dialog-frames",
      setup: async (t) => {
        const r = await t.must("iframe_interact", { iframeSelector: `#${frame}`, action: "click", selector: "#ask" }, { timeout: 8000 });
        match(JSON.stringify(r.json), /"dialog"/);
      },
      args: { action: "accept" },
      check: async (_, page) => deepEqual(await answers(page), [`${frame} true`]),
    });
  }
  dialogs("handle_dialog", "one dialog after the other", {
    setup: openWith("#chain"),
    run: async (t) => {
      const messages = [];
      let last;
      for (const action of ["accept", "dismiss", "accept"]) {
        // The next question opens a moment after the answer.
        const blocked = await eventually(() => t.call("get_page_info", {}, { timeout: 8000 }), (r) => r.error === "DIALOG_OPEN", "no dialog is open");
        messages.push(blocked.json.dialog.message);
        last = await t.must("handle_dialog", { action });
      }
      return { ...last, messages };
    },
    check: async (r, page) => {
      deepEqual(r.messages, ["question 1", "question 2", "question 3"]);
      deepEqual(await eventually(() => page.eval("answers.slice()"), (a) => a.length === 3, "the page is still waiting"), ["1 true", "2 false", "3 true"]);
    },
  });
  dialogs("handle_dialog", "one dialog after the other, answered at once: each is named before it is answered", {
    run: async (t) => {
      const said = [(await t.must("click", { selector: "#chain" }, { timeout: 8000 })).text];
      const unnamed = [];
      let last;
      for (let calls = 0, done = 0; done < 3 && calls < 12; calls++) {
        last = await t.call("handle_dialog", { action: done === 1 ? "dismiss" : "accept" });
        const reply = JSON.parse(last.raw.content[0].text);
        // The next question may open just after the reply: then this call is refused, and names it.
        if (reply.success) {
          done++;
          if (!said.join().includes(reply.dialog.message)) unnamed.push(reply.dialog.message);
        } else await sleep(50);
        said.push(last.text);
      }
      return { ...last, unnamed };
    },
    check: async (r, page) => {
      deepEqual(r.unnamed, []);
      deepEqual(await eventually(() => page.eval("answers.slice()"), (a) => a.length === 3, "the page is still waiting"), ["1 true", "2 false", "3 true"]);
    },
  });
  dialogs("handle_dialog", "opened by the page while another tool runs", {
    setup: (t) => t.must("click", { selector: "#soon", observe: false }),
    run: async (t) => {
      const waiting = t.call("wait_for_text", { text: "never", timeout: 1500 }, { timeout: 8000 });
      const blocked = await eventually(() => t.call("click", { selector: "#after" }, { timeout: 8000 }), (r) => r.error === "DIALOG_OPEN" || /"dialog"/.test(r.text), "no dialog is open", 8000);
      const answered = await t.must("handle_dialog", { action: "accept" });
      await waiting;
      return { ...answered, blocked };
    },
    check: async (_, page) => deepEqual(await answers(page), ["soon true"]),
  });
  dialogs("evaluate_script", "a dialog the script itself opens is answered by handle_dialog", {
    setup: (t) => t.must("click", { selector: "#after" }),
    run: async (t) => {
      const running = t.call("evaluate_script", { script: `return "said " + confirm("from a script?")` }, { timeout: 12000 });
      await sleep(700);
      await t.call("handle_dialog", { action: "accept" }, { timeout: 8000 });
      return running;
    },
    check: (r) => match(r.text, /said true/),
  });
  // Nothing is left held: the tab works, and its next dialog is answered.
  dialogs("handle_dialog", "after the page was left with a dialog open", {
    setup: async (t) => {
      await openWith("#confirm")(t);
      const { json } = await t.must("list_tabs", {});
      const tabId = json.tabs.find((x) => x.url.includes(t.key)).id;
      // The user reloads it: another document, but still the session's page.
      await t.extension(`chrome.tabs.reload(${tabId}).then(() => true)`);
      await eventually(() => t.call("get_page_info", {}), (r) => /TAB_NAVIGATED/.test(String(r.error)), "the reload was not told");
    },
    run: async (t) => {
      await openWith("#confirm")(t);
      return t.call("handle_dialog", { action: "dismiss" });
    },
    check: async (_, page) => deepEqual(await answers(page), ["confirm false"]),
  });
  dialogs("close_tab", "with a dialog open", {
    setup: openWith("#confirm"),
    args: async (t) => ({ tabId: (await t.must("list_tabs", {})).json.tabs.find((x) => x.url.includes(t.key)).id }),
    check: async (_, page) => equal(await page.exists(), false),
  });
  dialogs("finish_session", "with a dialog open", {
    setup: openWith("#confirm"),
    args: {},
    check: async (_, page) => equal(await page.exists(), false),
  });

  // Firefox only: Chromium has no hook in the page and asks no requests.
  const inFirefox = (tool, name, test) => dialogs(tool, name, { browsers: ["firefox"], ...test });
  inFirefox("handle_dialog", "an extra answer does not open the way to a dialog nobody has named", {
    setup: async (t) => {
      await openWith("#alert")(t);
      await t.must("handle_dialog", { action: "accept" });
      match(String((await t.call("handle_dialog", { action: "accept" })).error), /Nothing was answered\. No other dialog is open/);
      await t.must("click", { selector: "#soon", observe: false });
      await sleep(700);
    },
    run: async (t, page) => {
      const refused = await t.call("handle_dialog", { action: "accept" });
      const soFar = await page.eval("answers.slice()");
      return { ...(await t.must("handle_dialog", { action: "dismiss" })), refused, soFar };
    },
    check: async (r, page) => {
      match(String(r.refused.error), /Nothing was answered\. .*soon\?/);
      deepEqual(r.soFar, ["alert done"]);
      equal(r.json.dialog.message, "soon?");
      deepEqual(await eventually(() => page.eval("answers.slice()"), (a) => a.length === 2, "the page got no answer"), ["alert done", "soon false"]);
    },
  });
  const hookRequests = (t) => t.session.site.requests.filter((r) => r.path.includes("__autodom")).map((r) => r.url);
  const native = (t, answer) => t.session.driver.nativeDialogs(t.key, answer);
  const nativeOpen = (t) => eventually(() => native(t), (d) => d.length, "the browser shows no dialog");
  const settings = (t, features) => t.extension(`chrome.storage.local.set({ "autodom.features": ${JSON.stringify(features)} }).then(() => true)`);

  inFirefox("handle_dialog", "two frames ask at once: each dialog is named before it is answered", {
    page: "/dialog-frames",
    setup: async (t, page) => {
      await page.eval(`(same.contentWindow.postMessage("ask", "*"), cross.contentWindow.postMessage("ask", "*"), true)`);
      await sleep(700);
    },
    run: async (t) => {
      const named = [];
      let last;
      for (const action of ["accept", "dismiss"]) {
        const blocked = await t.call("get_page_info", {});
        named.push(blocked.json?.dialog?.message);
        last = await t.must("handle_dialog", { action });
        equal(last.json.dialog.message, named.at(-1));
      }
      return { ...last, named };
    },
    check: async (r, page) => {
      const seen = await eventually(() => page.eval("answers.slice()"), (a) => a.length === 2, "a frame got no answer");
      deepEqual([...r.named].sort(), ["in the frame cross", "in the frame same"]);
      deepEqual(seen.sort(), r.named.map((text, i) => `${text.split(" ").at(-1)} ${i === 0}`).sort());
    },
  });
  // By the add-on: the driver runs nothing in a tab that shows a native dialog.
  const removeFrame = async (t) => {
    const removed = await t.extension(`(async () => {
      const tab = (await chrome.tabs.query({})).find((x) => x.url?.includes(${JSON.stringify(t.key)}));
      const [frame] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => (document.getElementById("cross").remove(), !document.getElementById("cross")) });
      return frame.result;
    })()`);
    equal(removed, true);
  };
  inFirefox("handle_dialog", "two frames ask, the reported one is removed: nothing is answered in its place", {
    page: "/dialog-frames",
    setup: async (t, page) => {
      await page.eval(`(cross.contentWindow.postMessage("ask", "*"), true)`);
      await eventually(() => t.call("get_page_info", {}), (r) => r.json?.dialog?.message === "in the frame cross", "the first dialog is not reported");
      await page.eval(`(same.contentWindow.postMessage("ask", "*"), true)`);
      await sleep(400);
      await removeFrame(t);
    },
    run: async (t, page) => {
      const early = await t.call("handle_dialog", { action: "accept" });
      const soFar = await page.eval("answers.slice()");
      return { ...(await t.must("handle_dialog", { action: "dismiss" })), early, soFar };
    },
    check: async (r, page) => {
      match(String(r.early.error), /reported is no longer open\. Nothing was answered\. .*in the frame same/);
      deepEqual(r.soFar, []);
      equal(r.json.dialog.message, "in the frame same");
      deepEqual(await answers(page), ["same false"]);
    },
  });
  for (const [kind, page, button] of [["held", "/dialog-frames", "#ask"], ["native", "/dialog-frame-none", "#confirm"]]) {
    inFirefox("handle_dialog", `the frame with the dialog is removed (${kind})`, {
      page,
      setup: async (t, top) => {
        const { text } = await t.must("iframe_interact", { iframeSelector: "#cross", action: "click", selector: button }, { timeout: 8000 });
        match(text, /"dialog"/);
        equal((await t.call("get_page_info", {})).error, "DIALOG_OPEN");
        await removeFrame(t);
      },
      args: { action: "accept" },
      expectsError: true,
      check: async (r, _, t) => {
        match(String(r.error), /reported is no longer open\. Nothing was answered/);
        equal((await t.call("get_page_info", {})).error, undefined);
        await t.must("navigate", { url: t.url("/second") });
      },
    });
    inFirefox("navigate", `after the frame with the dialog was removed (${kind})`, {
      page,
      setup: async (t, top) => {
        await t.must("iframe_interact", { iframeSelector: "#cross", action: "click", selector: button }, { timeout: 8000 });
        await removeFrame(t);
      },
      args: (t) => ({ url: t.url("/second") }),
      check: (_, top) => titled(top, "Second"),
    });
  }
  inFirefox("handle_dialog", "a page and its popup both wait: no success before the page has its answer", {
    page: "/dialog-opener",
    setup: async (t, page) => {
      await page.userClick("popup");
      const popup = t.page("/dialogs?popup");
      await titled(popup, "Dialogs");
      await page.eval("later()");
      await sleep(300);
      await popup.eval(`later("confirm")`);
      await sleep(300);
    },
    run: async (t, page) => {
      const early = await t.call("handle_dialog", { action: "accept" });
      const soFar = await page.eval("answers.slice()");
      const { json } = await t.must("list_tabs", {});
      await t.must("pin_tab", { tabId: json.tabs.find((x) => x.url.includes("?popup")).id });
      return { ...(await t.must("handle_dialog", { action: "accept" })), early, soFar };
    },
    check: async (r, page, t) => {
      deepEqual(r.soFar, []);
      match(String(r.early.error), /has the answer but is still waiting/);
      deepEqual(await answers(page), ["opener true"]);
      deepEqual(await answers(t.page("/dialogs?popup")), ["confirm true"]);
    },
  });
  inFirefox("handle_dialog", "under a service worker that answers every fetch", {
    page: "/dialog-worker",
    setup: async (t, page) => {
      await eventually(() => page.eval("window.controlled === true"), Boolean, "the service worker does not control the page");
      await openWith("#confirm")(t);
    },
    args: { action: "dismiss" },
    check: async (_, page) => deepEqual(await answers(page), ["confirm false"]),
  });
  inFirefox("handle_dialog", "a page that allows no requests: only the user can answer", {
    page: "/dialogs-none",
    setup: async (t) => {
      const { json } = await t.must("click", { selector: "#confirm" }, { timeout: 8000 });
      equal(json.page_changes.dialog.message, "strict?");
      match(json.hint, /Only the user can answer it/);
      deepEqual(await nativeOpen(t), [{ type: "confirm", text: "strict?" }]);
    },
    args: { action: "accept" },
    expectsError: true,
    check: async (r, page, t) => {
      match(String(r.error), /^handle_dialog is not possible in Firefox: .*only the user can answer/);
      equal((await t.call("get_page_info", {})).error, "DIALOG_OPEN");
      await native(t, "dismiss");
      deepEqual(await answers(page), ["confirm false"]);
      await eventually(() => t.call("get_page_info", {}), (x) => x.error === undefined, "a dialog still counts as open");
    },
  });
  inFirefox("handle_dialog", "the page sees no difference, except how a function prints and one error text", {
    page: undefined,
    run: async (t) => {
      const own = "/dialog-values?own";
      // The same page as Firefox alone shows it: loaded while there is no hook.
      t.undo(() => settings(t, {}));
      await settings(t, { dialogWatch: "off" });
      await eventually(() => t.extension("chrome.scripting.getRegisteredContentScripts().then((all) => all.length)"), (n) => n === 0, "the hook is still registered");
      await t.extension(`chrome.tabs.create({ url: ${JSON.stringify(t.url(own))}, active: false }).then(() => true)`);
      await titled(t.page(own), "Dialog values");
      await settings(t, {});
      await eventually(() => t.extension("chrome.scripting.getRegisteredContentScripts().then((all) => all.length)"), (n) => n === 2, "the hook is not registered");

      await t.must("navigate", { url: t.url("/dialog-values?ours") });
      const page = t.page("/dialog-values?ours");
      await t.must("click", { selector: "#start" }); // from here on AutoDOM watches the tab
      const looks = [await page.eval("look()"), await t.page(own).eval("look()")];
      const count = await page.eval("calls.length");
      let last;
      const texts = [];
      for (let n = 0; n < count; n++) {
        await page.eval(`ask(${n})`);
        const { json } = await eventually(() => t.call("get_page_info", {}), (r) => r.error === "DIALOG_OPEN", `call ${n} opened no dialog`);
        texts.push([json.dialog.type, json.dialog.message]);
        last = await t.must("handle_dialog", { action: n % 2 ? "dismiss" : "accept" });
        await eventually(() => page.eval("results.length"), (done) => done === n + 1, `call ${n} did not return`);
      }
      const nativeTexts = [];
      for (let n = 0; n < count; n++) {
        await t.page(own).eval(`ask(${n})`);
        const [dialog] = await eventually(() => t.session.driver.nativeDialogs(own), (d) => d.length, `call ${n} opened no native dialog`);
        nativeTexts.push([dialog.type, dialog.text]);
        await t.session.driver.nativeDialogs(own, n % 2 && dialog.type !== "alert" ? "dismiss" : "accept");
        await eventually(() => t.page(own).eval("results.length").catch(() => -1), (done) => done === n + 1, `native call ${n} did not return`);
      }
      const addresses = await page.eval("performance.getEntriesByType('resource').map((e) => e.name).filter((name) => name.includes('autodom'))");
      return { ...last, looks, texts, nativeTexts, addresses, results: [await page.eval("results.slice()"), await t.page(own).eval("results.slice()")] };
    },
    check: (r) => {
      const [{ printed, ...ours }, { printed: native, ...own }] = r.looks;
      deepEqual(native, ["alert", "confirm", "prompt"].map((name) => `function ${name}() {\n    [native code]\n}`));
      deepEqual(printed, Array(3).fill("function () {\n    [native code]\n}")); // a Proxy has no name here
      // In one message Firefox quotes the page's own code, which a wrapper hides.
      match(own.errors[4], /can't convert Object\.create\(\.\.\.\) to string$/);
      own.errors[4] = own.errors[4].replace("Object.create(...)", "Object");
      deepEqual(ours, own);
      deepEqual(r.texts, r.nativeTexts);
      deepEqual(r.results[0], r.results[1]);
      // The page can list the requests: a random ID and nothing else.
      ok(r.addresses.length > 0);
      for (const address of r.addresses) match(address, /\/__autodom_dialog__\?[0-9a-f]{32}$/);
    },
  });
  inFirefox("handle_dialog", "the user's own tab shows its native dialog", {
    run: async (t) => {
      const url = t.url("/dialogs?mine");
      await t.extension(`chrome.tabs.create({ url: ${JSON.stringify(url)}, active: false }).then(() => true)`);
      const page = t.page("/dialogs?mine");
      // Not the title: that is there before the button.
      await eventually(() => page.eval("document.readyState").catch(() => ""), (now) => now === "complete", "the page did not load");
      await page.userClick("confirm");
      deepEqual(await eventually(() => t.session.driver.nativeDialogs("/dialogs?mine"), (d) => d.length, "the browser shows no dialog"), [{ type: "confirm", text: "sure?" }]);
      const r = await t.call("handle_dialog", { action: "accept" });
      await t.session.driver.nativeDialogs("/dialogs?mine", "accept");
      return { ...r, answers: await answers(page) };
    },
    expectsError: true,
    check: (r) => {
      match(String(r.error), /no dialog/i); // AutoDOM's tab has none
      deepEqual(r.answers, ["confirm true"]);
    },
  });
  const usersTab = async (t, path) => {
    const tabId = await t.extension(`chrome.tabs.create({ url: ${JSON.stringify(t.url(path))}, active: false }).then((tab) => tab.id)`);
    await eventually(() => t.page(t.key).eval("document.readyState").catch(() => ""), (now) => now === "complete", "the page did not load");
    return tabId;
  };
  inFirefox("handle_dialog", "a tab of the user's that AutoDOM adopted: only the user can answer", {
    page: undefined,
    setup: async (t) => {
      const tabId = await usersTab(t, "/dialogs");
      await t.must("pin_tab", { tabId });
      const { json } = await t.must("click", { selector: "#confirm" }, { timeout: 8000 });
      match(json.hint, /Only the user can answer it/);
      deepEqual(await nativeOpen(t), [{ type: "confirm", text: "sure?" }]);
    },
    args: { action: "accept" },
    expectsError: true,
    check: async (r, page, t) => {
      match(String(r.error), /^handle_dialog is not possible in Firefox: AutoDOM did not open this tab, .*only the user can answer/);
      await native(t, "accept");
      deepEqual(await answers(page), ["confirm true"]);
    },
  });
  inFirefox("click", "the same with dialogWatch off, on the second page of the tab: told at once", {
    page: undefined,
    setup: async (t) => {
      t.undo(() => settings(t, {}));
      await settings(t, { dialogWatch: "off" });
      await t.must("pin_tab", { tabId: await usersTab(t, "/dialogs") });
      await t.must("click", { selector: "#after" });
      await t.must("navigate", { url: t.url("/dialogs?second") });
    },
    args: { selector: "#confirm" },
    timeout: 8000,
    check: async (r, _, t) => {
      match(String(r.json?.hint), /Only the user can answer it/);
      deepEqual(await nativeOpen(t), [{ type: "confirm", text: "sure?" }]);
      await native(t, "accept");
      deepEqual(await answers(t.page("/dialogs?second")), ["confirm true"]);
    },
  });
  inFirefox("handle_dialog", "the same with dialogWatch always: the agent answers", {
    page: undefined,
    setup: async (t) => {
      t.undo(() => settings(t, {}));
      await settings(t, { dialogWatch: "always" });
      await t.must("pin_tab", { tabId: await usersTab(t, "/dialogs") });
      await openWith("#confirm")(t);
      deepEqual(await native(t), []);
    },
    args: { action: "accept" },
    check: async (_, page) => deepEqual(await answers(page), ["confirm true"]),
  });

  // All three functions and the one the page has saved open the browser's own dialog.
  const nativeAgain = async (t, page) => {
    const expected = { alert: "undefined", confirm: "true", prompt: "text", saved: "text" };
    for (const [n, name] of Object.keys(expected).entries()) {
      await page.eval(`start("${name}")`);
      const [dialog] = await eventually(() => native(t), (d) => d.length, `${name} opened no dialog`);
      equal(dialog.text, `from ${name}`);
      await native(t, "accept");
      await eventually(() => page.eval("results.length").catch(() => -1), (done) => done === n + 1, `${name} did not return`);
    }
    deepEqual(await page.eval("results.slice()"), Object.entries(expected).map(([name, value]) => `${name}: ${value}`));
    deepEqual(hookRequests(t), []);
  };
  const isPlain = (page) => eventually(() => page.eval("[alert, confirm, prompt].map(String).join()"), (all) => /alert.*confirm.*prompt/s.test(all), "the page does not have the browser's own functions back");
  const disabled = (name, prepare) =>
    inFirefox("handle_dialog", `the add-on is turned off: ${name}`, {
      page: undefined,
      run: async (t) => {
        await prepare(t, t.page(t.key));
        const r = await t.call("handle_dialog", { action: "accept" }); // no dialog; the page is what counts
        await t.session.driver.disable();
        return r;
      },
      expectsError: true,
      check: async (r, page, t) => {
        match(String(r.error), /no dialog is showing|NO_AUTODOM_TAB/i);
        await nativeAgain(t, page);
      },
    });
  disabled("a tab of the user's", async (t, page) => {
    await usersTab(t, "/dialog-early");
    await isPlain(page);
  });
  disabled("a tab given back by finish_session", async (t, page) => {
    await settings(t, { dialogWatch: "always" });
    await t.must("pin_tab", { tabId: await usersTab(t, "/dialog-early") });
    await openWith("#go")(t);
    await t.must("handle_dialog", { action: "accept" });
    await page.eval("(results.length = 0)");
    await t.must("finish_session", {});
    await isPlain(page);
  });
  disabled("AutoDOM's own tab", async (t) => {
    await t.must("navigate", { url: t.url("/dialog-early") });
  });
  for (const [name, end] of [
    ["reloaded", (t) => t.extension("chrome.runtime.reload()").catch(() => {})],
    ["turned off", (t) => t.session.driver.disable()],
  ]) {
    inFirefox("get_page_info", `the add-on is ${name} while a dialog is held`, {
      setup: openWith("#confirm"),
      expectsError: true,
      check: async (r, page, t) => {
        equal(r.error, "DIALOG_OPEN");
        await end(t);
        deepEqual(await nativeOpen(t), [{ type: "confirm", text: "sure?" }]);
        deepEqual(hookRequests(t), []);
        await native(t, "accept");
        deepEqual(await answers(page), ["confirm true"]);
      },
    });
  }
  inFirefox("handle_dialog", "the user takes the tab over while a dialog is open", {
    setup: async (t) => {
      await openWith("#confirm")(t);
      await t.extension(`chrome.tabs.query({}).then((tabs) => chrome.scripting.executeScript({ target: { tabId: tabs.find((x) => x.url?.includes(${JSON.stringify(t.key)})).id }, func: () => chrome.runtime.sendMessage({ type: "AUTODOM_TAKEOVER", on: true }) })).then(() => true)`);
      deepEqual(await nativeOpen(t), [{ type: "confirm", text: "sure?" }]);
    },
    args: { action: "accept" },
    expectsError: true,
    check: async (r, page, t) => {
      match(String(r.error), /USER_TAKEOVER|only the user can answer/);
      await native(t, "accept");
      deepEqual(await answers(page), ["confirm true"]);
    },
  });
  inFirefox("handle_dialog", "dialogWatch off: the native dialog", {
    setup: async (t) => {
      t.undo(() => settings(t, {}));
      await settings(t, { dialogWatch: "off" });
      await t.call("click", { selector: "#confirm" }, { timeout: 8000 });
      deepEqual(await nativeOpen(t), [{ type: "confirm", text: "sure?" }]);
    },
    args: { action: "accept" },
    expectsError: true,
    check: async (r, page, t) => {
      match(String(r.error), /^handle_dialog is not possible in Firefox: .*only the user can answer/);
      await native(t, "accept");
      deepEqual(await answers(page), ["confirm true"]);
      deepEqual(hookRequests(t), []);
    },
  });
  inFirefox("handle_dialog", "no request reaches the site: from a page, without a link, or after a dialog", {
    setup: async (t, page) => {
      await t.must("click", { selector: "#forge" });
      deepEqual(await answers(page), ["forged rejected,rejected,rejected"]);
      await openWith("#confirm")(t);
    },
    args: { action: "accept" },
    check: async (_, page, t) => {
      await eventually(() => page.eval("answers.length"), (n) => n === 2, "the page got no answer");
      t.undo(() => t.session.startServer());
      await t.session.mcp.kill(); // not close(): that ends the session, and with it the tab
      await sleep(1500);
      await page.userClick("confirm");
      deepEqual(await nativeOpen(t), [{ type: "confirm", text: "sure?" }]);
      await native(t, "dismiss");
      deepEqual(await page.eval("answers.slice(1)"), ["confirm true", "confirm false"]);
      // The same while Firefox has suspended AutoDOM's background page.
      const asleep = `const { extension } = WebExtensionPolicy.getByID(${JSON.stringify(FIREFOX_ID)});`;
      await t.session.driver.privileged(`${asleep} await extension.terminateBackground({ disableResetIdleForTest: true });`);
      equal(await t.session.driver.privileged(`${asleep} return extension.backgroundState`), "stopped");
      await page.userClick("confirm");
      deepEqual(await nativeOpen(t), [{ type: "confirm", text: "sure?" }]);
      await native(t, "accept");
      deepEqual(await page.eval("answers.slice(3)"), ["confirm true"]);
      deepEqual(hookRequests(t), []);
    },
  });

  // "Leave this page?" comes only once the user has used the page.
  const asksToLeave = async (t, page) => {
    // A press: after a click by script, Marionette of Firefox 153 answers the question itself.
    await page.userPress("touch");
    // It also does in the tab it has selected.
    await t.session.driver.privileged("");
    t.undo(() => native(t, "accept"));
  };
  const tabOf = async (t) => ({ tabId: (await t.must("list_tabs", {})).json.tabs.find((x) => x.url.includes(t.key)).id });
  for (const [tool, name, args] of [
    ["navigate", "", (t) => ({ url: t.url("/second") })],
    ["navigate", ", waitUntil none", (t) => ({ url: t.url("/second"), waitUntil: "none" })],
    ["navigate", ", reload", () => ({ action: "reload" })],
    ["navigate", ", back", () => ({ action: "back" })],
    ["close_tab", "", tabOf],
    ["finish_session", "", () => ({})],
  ]) {
    inFirefox(tool, `a page that asks before it is left${name}: only the user can answer`, {
      page: "/second",
      setup: async (t, page) => {
        await t.must("navigate", { url: t.url("/ask-to-leave") }); // so that there is a page to go back to
        await titled(page, "Ask to leave");
        await asksToLeave(t, page);
      },
      args,
      expectsError: true,
      check: async (r, _, t) => {
        if (tool === "finish_session") match(String(r.error), /^The session has ended\. Tab \d+ is still open and was left to the user/);
        else match(String(r.error), new RegExp(`^${tool} is not possible in Firefox: .*only the user can answer`));
        equal((await nativeOpen(t)).length, 1);
        await native(t, "dismiss");
        await titled(t.page(t.key), "Ask to leave");
        // Still AutoDOM's tab, unless the session has ended.
        if (tool !== "finish_session") equal((await t.must("get_page_info", {})).json.title, "Ask to leave");
      },
    });
  }
  inFirefox("close_tab", "a tab of the user's is put back, not closed: not with force, and its page is not asked", {
    page: undefined,
    setup: async (t) => {
      const page = t.page(t.key);
      const tabId = await usersTab(t, "/ask-to-leave");
      await t.must("pin_tab", { tabId });
      await asksToLeave(t, page);
      t.lent = tabId;
    },
    args: (t) => ({ tabId: t.lent, force: true }),
    check: async (r, page) => {
      equal(r.json.released, true);
      await titled(page, "Ask to leave");
    },
  });
  dialogs("navigate", "back: a page that asks before it is left names the dialog", {
    browsers: ["chrome"], // Firefox: "only the user can answer", above
    page: undefined,
    run: async (t, page) => {
      await t.must("navigate", { url: t.url("/basic") });
      await t.must("navigate", { url: t.url("/ask-to-leave") });
      await page.userClick("touch");
      return t.call("navigate", { action: "back" });
    },
    check: async (r, page, t) => {
      equal(r.json.page_changes.dialog.type, "beforeunload");
      await t.must("handle_dialog", { action: "dismiss" });
      equal(await page.eval("document.title"), "Ask to leave");
      await t.must("navigate", { action: "back" });
      await t.must("handle_dialog", { action: "accept" });
      await titled(page, "Basic");
    },
  });
  for (const [name, args] of [["an address", (t) => ({ url: t.url("/second") })], ["reload", () => ({ action: "reload" })]]) {
    dialogs("navigate", `${name}: a page that asks before it is left names the dialog`, {
      browsers: ["chrome"],
      page: "/ask-to-leave",
      run: async (t, page) => {
        await page.userClick("touch");
        return t.call("navigate", args(t));
      },
      check: async (r, page, t) => {
        equal(r.json.page_changes.dialog.type, "beforeunload");
        await t.must("handle_dialog", { action: "dismiss" });
        equal(await page.eval("document.title"), "Ask to leave");
        await page.eval("window.old = true");
        equal((await t.must("navigate", args(t))).json.interrupted, "dialog");
        await t.must("handle_dialog", { action: "accept" });
        await eventually(() => page.eval("window.old === undefined && document.title").catch(() => ""), (title) => title === (name === "reload" ? "Ask to leave" : "Second"), "the tab did not go on");
      },
    });
  }
  dialogs("navigate", "a page that opens a dialog while it loads: the reply names it", {
    page: undefined,
    args: (t) => ({ url: t.url("/dialog-on-load") }),
    check: async (r, page, t) => {
      equal(r.json.page_changes.dialog.message, "early?");
      await t.must("handle_dialog", { action: "accept" });
      deepEqual(await answers(page), ["confirm true"]);
    },
  });
  dialogs("navigate", "a page that asks before it is left, but that no user has touched", {
    page: "/ask-to-leave",
    args: (t) => ({ url: t.url("/second") }),
    check: (_, page) => titled(page, "Second"),
  });
}

// ─── csp ─────────────────────────────────────────────────────
{
  const csp = inGroup("csp", { page: "/csp" });
  csp("click", "strict page", { args: { selector: "#go" }, check: (_, page) => sawEvent(page, "click:go") });
  csp("type_text", "strict page", { args: { selector: "#name", text: "Ada" }, check: async (_, page) => equal(await valueOf(page, "name"), "Ada") });
  csp("take_snapshot", "strict page", { check: (r) => match(r.text, /button "Go/) });
  csp("execute_code", "strict page", {
    args: { code: `document.title = "from script"; return 42` },
    check: async (r, page) => {
      match(r.text, /\b42\b/);
      equal(await page.eval("document.title"), "from script");
    },
    firefox: notInFirefox("execute_code"),
  });
  for (const [tool, key] of [["execute_code", "code"], ["evaluate_script", "script"], ["execute_async_script", "script"]]) {
    csp(tool, "a page that allows code", { page: "/basic", args: { [key]: `document.title = "from script"; return 42` }, check: async (r, page) => {
      match(r.text, /\b42\b/);
      equal(await page.eval("document.title"), "from script");
    } });
  }
  // Neither has a way around a page's CSP, in any browser: they must say it failed.
  for (const tool of ["evaluate_script", "execute_async_script"]) {
    csp(tool, "strict page: reports that the page blocks code", {
      args: { script: `document.title = "from script"; return 42` },
      expectsError: true,
      check: async (r, page) => {
        match(String(r.error), /content security policy|csp|unsafe-eval/i);
        equal(await page.eval("document.title"), "Strict");
      },
      firefox: notInFirefox(tool),
    });
  }
}

// ─── restricted ──────────────────────────────────────────────
{
  const restricted = inGroup("restricted", { expectsError: true });
  const browserPage = { chrome: "chrome://version/", firefox: "about:config" };
  // The reason must be the page itself, not a missing element or tab.
  const refusesPage = (r) => match(String(r.error), /restricted|takes http:\/\/ and https:\/\/ addresses|cannot (?:access|inject)|illegal url|host permission|chrome:\/\/|about:/i);
  restricted("navigate", "browser page: acting on it is refused", {
    run: async (t) => {
      const opened = await t.call("navigate", { url: browserPage[t.browser] });
      return opened.error === undefined ? t.call("click", { selector: "body" }) : opened;
    },
    check: refusesPage,
  });
  restricted("open_new_tab", "a bad address is refused or reported", {
    run: async (t) => {
      const opened = await t.call("open_new_tab", { url: "http://nothing-here.invalid/" });
      return opened.error === undefined ? t.call("click", { selector: "#go" }) : opened;
    },
    check: (r) => match(String(r.error), /error page|could not|failed|host permission/i),
  });
  restricted("take_snapshot", "add-on store: refused with a reason", {
    browsers: ["firefox"],
    run: async (t) => {
      await t.call("navigate", { url: t.url("/basic", RESTRICTED_HOST) });
      return t.call("take_snapshot", {});
    },
    check: (r) => equal(r.error, "Cannot inject script into this page: it is restricted. Firefox shows a page of its own at this address, on which no add-on may act: an error page because the address could not be opened, a blank page, or its PDF viewer. (Missing host permission for the tab)"),
  });
  const NO_ACCESS = 'AutoDOM has no access to websites in Firefox. Open the AutoDOM panel and choose "Allow access to websites".';
  const ASK = 'Open the AutoDOM panel and choose "Allow access to websites".';
  const SOME_SITES = `AutoDOM has access to some websites only, and Firefox lets it take a picture of a tab or record one only with access to all of them. ${ASK}`;
  const OTHER_SITE = `AutoDOM has no access to this website in Firefox, only to some others. ${ASK}`;
  const RESTRICTED_PAGE = "Cannot inject script into this page: it is restricted. Firefox lets no add-on act on its own pages (about:, view-source:) or on Mozilla's add-on and account sites. (Missing host permission for the tab)";
  restricted("click", "the user took the access to websites away: says so, and works once they give it back", {
    browsers: ["firefox"],
    alone: true,
    expectsError: false,
    timeout: 30000,
    run: async (t) => {
      const act = async (tool, args) => (await t.call(tool, args)).error;
      await t.must("navigate", { url: t.url("/basic") });
      await t.driver.revokeSiteAccess();
      equal(await act("click", { selector: "#go" }), NO_ACCESS);
      equal(await act("take_snapshot", {}), NO_ACCESS);
      equal(await act("take_screenshot", {}), NO_ACCESS);
      equal(await act("get_cookies", {}), NO_ACCESS);
      match((await t.must("autodom_diagnostics")).text, /"siteAccess":\s*false/);
      // Not this error where no add-on may act anyway.
      await t.call("navigate", { url: "https://addons.mozilla.org/" });
      await eventually(() => t.must("list_tabs").then((r) => r.text), (text) => text.includes("addons.mozilla.org"), "the tab did not go there");
      equal(await act("click", { selector: "body" }), RESTRICTED_PAGE);
      await t.must("navigate", { url: t.url("/basic") });

      const { sidebar } = t.driver;
      const button = `document.querySelector("#siteAccessArea:not([hidden]) button")`;
      await t.driver.clickBrowser("#autodom_eziocode_github_io-BAP");
      await eventually(sidebar.isOpen, Boolean, "the sidebar did not open");
      await sidebar.click(button);
      await t.driver.answerPermissionPrompt(false);
      await eventually(() => sidebar.eval(`document.getElementById("siteAccessArea").textContent`), (text) => text.includes("Access was not given"), "the panel does not say that it was refused");
      equal(await act("click", { selector: "#go" }), NO_ACCESS);
      await sidebar.click(button);
      await t.driver.answerPermissionPrompt(true);
      await eventually(() => sidebar.eval(`document.getElementById("siteAccessArea").hidden`), Boolean, "the button is still there");
      return t.call("click", { selector: "#go" });
    },
    check: async (_, page, t) => {
      await sawEvent(page, "click:go");
      equal((await t.must("take_screenshot", {})).images.length, 1);
      // The dialog watch of a page opened from now on is back too.
      await t.must("navigate", { url: t.url("/dialogs") });
      match((await t.must("click", { selector: "#confirm" })).text, /sure\?/);
      await t.must("handle_dialog", { action: "accept" });
    },
  });
  restricted("take_screenshot", "with access to one website only: that site works, and a picture asks for all", {
    browsers: ["firefox"],
    alone: true,
    expectsError: false,
    timeout: 30000,
    run: async (t) => {
      const act = async (tool, args) => (await t.call(tool, args)).error;
      const page = t.page(t.key);
      await t.must("navigate", { url: t.url("/basic") });
      await t.driver.revokeSiteAccess(["http://127.0.0.1/*"]);
      await t.must("click", { selector: "#go" });
      await sawEvent(page, "click:go");
      equal(await act("take_screenshot", {}), SOME_SITES);
      equal((await fromPanel(t, "tab_recording_start")).error, SOME_SITES);
      await t.must("navigate", { url: t.url("/form", "localhost") });
      equal(await act("click", { selector: "#send" }), OTHER_SITE);
      // A frame of a site without access, in a page of the one that has it.
      await t.must("navigate", { url: t.url("/frames") });
      const inFrame = `AutoDOM has no access to the site of this frame (localhost) in Firefox, only to some others. ${ASK}`;
      const { json: listed } = await t.must("list_iframes");
      const { frameId, documentId } = (listed.iframes || listed.frames).find((f) => (f.url || f.src).includes("?cross"));
      const press = { action: "click", selector: "#inner" };
      equal(await act("iframe_interact", { frameId, documentId, ...press }), `iframe interaction failed: ${inFrame}`);
      equal(await act("iframe_interact", { iframeSelector: "#cross", ...press }), inFrame.replace("this frame", "a frame in this page"));
      equal(await act("click", { frameId, selector: "#inner" }), inFrame);
      // It is in that frame only; #inner is in the other one too, so the search is not complete either.
      for (const selector of ["#only", "#inner"]) equal(await act("click", { selector }), `Target search incomplete: ${selector}. ${inFrame.replace("this frame", "a frame in this page")}`);
      await t.must("iframe_interact", { iframeSelector: "#same", ...press });
      // What Firefox leaves out without a word is said: a frame in media_list, a request of another site.
      const elsewhere = inFrame.replace("this frame", "a frame in this page");
      equal((await t.must("media_list")).json.note, elsewhere);
      equal(await act("media_control", { action: "play" }), elsewhere);
      match((await t.must("wait_for_network_idle", { idleTime: 100 })).json.note, /a request to another website may still be running/);
      const missing = /requests to other websites are missing here/;
      await t.must("har_start", { actions: false });
      await page.eval(`Promise.all(["/api/item?seen", ${JSON.stringify(t.url("/api/open?unseen", "localhost"))}].map((url) => fetch(url).then((r) => r.text()))).then(() => true)`);
      match((await t.must("wait_for_request", { urlPattern: "/api/item", since: "segment", timeout: 3000 })).json.note, missing);
      const { json: network } = await t.must("get_network_requests", { verbose: true });
      match(network.note, missing);
      deepEqual(network.requests.map((x) => x.url).filter((url) => url.includes("seen")).map((url) => /unseen/.test(url)), [false]);
      match((await t.must("har_stop", { path: join(t.dir, "some.har"), overwrite: true })).json.note, missing);
      match(JSON.parse(readFileSync(join(t.dir, "some.har"), "utf8")).log.comment, missing);
      const theirs = t.url("/api/open?ruled", "localhost");
      match(String(await act("network_rules", { action: "add", rules: [{ urlPattern: `${theirs}*`, do: "block" }] })), /has no access to localhost in Firefox, so the rule .* would do nothing/);
      match((await t.must("network_rules", { action: "add", rules: [{ urlPattern: "/api/open?ruled", do: "block" }] })).json.note, /Rules do not reach websites/);
      equal(await page.eval(`fetch(${JSON.stringify(theirs)}).then((r) => r.status, () => 0)`), 200, "it is not reached");
      await t.must("network_rules", { action: "clear" }); // the first rule that matches counts
      match((await t.must("network_rules", { action: "add", rules: [{ urlPattern: theirs, do: "mock", status: 418 }] })).json.note, /except mocks/);
      equal(await page.eval(`fetch(${JSON.stringify(theirs)}).then((r) => r.status, () => 0)`), 418, "a mock is");
      match((await t.must("network_rules", { action: "list" })).json.note, /Rules do not reach websites/);
      await t.must("network_rules", { action: "clear" });
      await t.must("navigate", { url: t.url("/form", "localhost") });
      // Judged step by step: it starts on a site without access and works on the one that has it.
      const { json } = await t.call("batch_actions", { actions: [{ tool: "navigate", params: { url: t.url("/basic") } }, { tool: "click", params: { selector: "#go" } }] });
      deepEqual(json.map((step) => step.result.success), [true, true], JSON.stringify(json));
      await sawEvent(page, "click:go");
      const blank = await t.extension(`chrome.tabs.create({ url: "about:blank", active: false }).then(({ id }) => id)`);
      await t.must("pin_tab", { tabId: blank });
      match(String(await act("click", { selector: "body" })), /the tab is blank \(about:blank\).*Call navigate first/);
      await t.must("navigate", { url: t.url("/basic") });

      const { sidebar } = t.driver;
      if (!(await sidebar.isOpen())) await t.driver.clickBrowser("#autodom_eziocode_github_io-BAP");
      await eventually(() => sidebar.eval(`document.getElementById("siteAccessArea").textContent`).catch(() => ""), (text) => /access to some websites only/.test(text), "the panel does not say what is missing");
      await sidebar.click(`document.querySelector("#siteAccessArea:not([hidden]) button")`);
      await t.driver.answerPermissionPrompt(true);
      await eventually(() => sidebar.eval(`document.getElementById("siteAccessArea").hidden`), Boolean, "the button is still there");
      return t.call("take_screenshot", {});
    },
    check: (r) => equal(r.images.length, 1),
  });
  restricted("set_viewport", "without access a size still comes and goes, and its window says that it has no sidebar", {
    browsers: ["firefox"],
    alone: true,
    expectsError: false,
    timeout: 30000,
    run: async (t) => {
      const page = t.page(t.key);
      const popups = () => t.extension(`chrome.windows.getAll().then((all) => all.filter((win) => win.type === "popup").length)`);
      await t.must("navigate", { url: t.url("/basic") });
      await t.must("emulate", { userAgent: "Fake/1" });
      await t.driver.revokeSiteAccess();
      await t.must("set_viewport", { width: 520, height: 420 });
      deepEqual(await page.eval("[innerWidth, innerHeight]"), [520, 420]);
      equal(await popups(), 1);
      const { error } = await t.call("emulate", { reset: true });
      match(String(error), /AutoDOM has no access to websites in Firefox, so it may keep the emulated user agent until it is reloaded/);
      equal(await popups(), 0);
      await t.must("set_viewport", { width: 520, height: 420 });
      // Last: the key press gives AutoDOM this tab until it goes to another page.
      await t.driver.pressKeysIn(t.key, "Alt+Shift+K");
      await eventually(() => t.driver.notifications(), (notes) => /This window has no sidebar/.test(notes["autodom.panel"] ?? ""), "nothing tells the user");
      equal(await t.driver.sidebar.isOpen(), false);
      return t.call("emulate", { reset: true });
    },
    check: (r) => equal(r.json.reset, true),
  });
  restricted("click", "AutoDOM knows the sites this Firefox closes to add-ons", {
    browsers: ["firefox"],
    expectsError: false,
    run: async (t) => {
      const theirs = await t.driver.privileged(`return Services.prefs.getDefaultBranch("").getStringPref("extensions.webextensions.restrictedDomains").split(",").sort()`);
      const ours = [...new Function("globalThis", "chrome", readFileSync(new URL("../../extension/firefox/site-access.js", import.meta.url), "utf8") + ";return globalThis.AutoDOMFirefoxAccess.RESTRICTED_HOSTS")({}, {})].sort();
      return { json: { theirs, ours }, text: "" };
    },
    check: ({ json }) => deepEqual(json.ours, json.theirs),
  });
  restricted("click", "works again on the next normal page", {
    page: undefined,
    expectsError: false,
    setup: async (t) => {
      await t.call("navigate", { url: browserPage[t.browser] });
      await t.must("navigate", { url: t.url("/basic") });
    },
    args: { selector: "#go" },
    check: (_, page) => sawEvent(page, "click:go"),
  });
}

// ─── network ─────────────────────────────────────────────────
{
  const network = inGroup("network", { page: "/network" });
  const press = (t, id) => t.must("click", { selector: `#${id}` });
  const reply = (page, name) => eventually(() => page.eval(`replies.find((r) => r.name === "${name}") || null`), Boolean, `no reply to "${name}"`);

  network("get_network_requests", "method, status and failures", {
    setup: async (t, page) => {
      await t.must("get_network_requests");
      await press(t, "post");
      await press(t, "missing");
      await reply(page, "missing");
    },
    args: { verbose: true },
    check: (r) => {
      const find = (part) => r.json.requests.find((x) => (x.url || "").includes(part));
      equal(find("/api/save")?.method, "POST");
      equal(find("/api/save")?.status, 201);
      equal(find("/api/none")?.status, 404);
    },
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  network("get_console_logs", "logs, warnings, errors and exceptions", {
    setup: async (t) => {
      await t.must("get_console_logs");
      for (const id of ["log", "throw", "violate"]) await press(t, id);
      await sleep(1200); // a hidden tab's timers run once a second in Firefox
    },
    args: { verbose: true },
    check: (r) => {
      for (const text of ["fixture log", "fixture warning", "fixture error", "fixture exception", "fixture rejection"]) ok(r.text.includes(text), `"${text}" is missing from ${r.text.slice(0, 200)}`);
    },
    cleanup: (t) => t.call("get_console_logs", { stop: true }),
  });
  network("wait_for_network_idle", "waits for a series of requests to end", {
    setup: async (t, page) => {
      await t.must("click", { selector: "#series", observe: false });
      await eventually(() => page.eval("window.done"), (n) => n >= 1, "the series did not start");
    },
    args: { idleTime: 500, timeout: 8000 },
    check: async (_, page) => equal(await page.eval("window.done"), 5),
  });
  network("wait_for_network_idle", "waits for a request that is still running", {
    setup: (t) => t.must("click", { selector: "#slow", observe: false }),
    args: { idleTime: 300, timeout: 6000 },
    check: async (_, page) => equal(await page.eval("replies.length"), 1),
  });

  network("wait_for_network_idle", "waits for a request that began with the page of a new tab", {
    page: undefined,
    setup: (t) => t.must("open_new_tab", { url: t.url("/network?auto") }),
    args: { idleTime: 300, timeout: 6000 },
    check: async (_, page) => equal(await page.eval("replies.length"), 1),
  });
  // The page of a new tab, on its way for 1.5 s.
  const coming = (tool, args, check) => network(tool, "in a new tab whose page is still coming: waits for that page", {
    page: undefined,
    setup: (t) => t.must("open_new_tab", { url: t.url(`${tool === "fill_form" ? "/form" : "/basic"}?wait=1500`) }),
    args,
    check: check ?? ((r) => ok(!r.json?.error, r.text)),
  });
  coming("wait_for_text", { text: "Hello Fixture", timeout: 5000 });
  coming("wait_for_element", { selector: "#go", timeout: 5000 });
  coming("wait_for_network_idle", { idleTime: 300, timeout: 5000 });
  coming("click", { selector: "#go", timeout: 5000 }, (_, page) => page.eval(`document.getElementById("go").isConnected`));
  coming("fill_form", { fields: [{ selector: "#user", value: "Ada" }] }, async (_, page) => equal(await page.eval("user.value"), "Ada"));
  network("execute_code", "a script that throws the browser's own words runs once, and they are told as they are", {
    args: { code: `window.runs = (window.runs || 0) + 1; throw new Error("Missing host permission for the tab");` },
    expectsError: true,
    check: async (r, page) => {
      equal(await page.eval("window.runs"), 1);
      match(String(r.error), /^(\w*Error: )?Missing host permission for the tab$/);
    },
  });
  network("click", "the page is replaced while it is still being parsed: nothing is clicked in the one that comes", {
    page: undefined,
    expectsError: true,
    run: async (t) => {
      await t.must("navigate", { url: t.url("/parsing"), waitUntil: "none" });
      await eventually(() => t.page("/parsing").eval("document.readyState").catch(() => ""), (now) => now === "loading", "the page did not begin");
      const click = t.call("click", { selector: "#go" });
      await sleep(300);
      await t.page("/parsing").eval(`setTimeout(() => (location.href = "/parsed"), 0)`);
      return click;
    },
    check: async (r, _, t) => {
      const next = () => t.page("/parsed").eval("document.readyState").catch(() => "");
      await eventually(next, (now) => now === "complete", "the other page did not come", 8000);
      await sleep(300);
      equal(await t.page("/parsed").eval("window.clicks || 0"), 0, r.text);
    },
  });
  network("click", "cancelled while the page of a new tab is still coming: nothing is clicked there", {
    browsers: ["firefox"],
    page: undefined,
    run: async (t) => {
      await t.driver.panel({ type: "SITE_ACCESS" }); // opens the sidebar
      const { json } = await t.must("open_new_tab", { url: t.url("/form?wait=2500") });
      await t.extension(`chrome.tabs.update(${json.tabId}, { active: true }).then(() => 1)`); // the chat works in the tab in front
      // The chat waits in the same tab, for longer than the click has: some of it begins right after the click.
      const calls = (n) => `Promise.all(Array.from({ length: ${n} }, (_, i) => new Promise((r) => setTimeout(r, i * 15)).then(() =>
        window.browser.runtime.sendMessage({ type: "CHAT_TOOL_CALL", tool: "wait_for_new_tab", params: { timeout: 4000 }, requestId: "e2e-" + i })))).then((all) => all.length)`;
      const chat = t.driver.sidebar.eval(calls(30));
      await sleep(50);
      await t.call("click", { selector: "#send" }, { timeout: 1200 }).then(() => assert.fail("the call was not cancelled"), () => {});
      equal(await chat, 30);
    },
    check: async (_, __, t) => equal(await t.page("/form").eval(`document.readyState + ":" + sent.textContent`), "complete:"),
  });
  coming("workflow_run", { workflow: { name: "Coming", steps: [{ action: "click", locator: { css: "#go" } }] }, stepTimeoutMs: 5000 }, (r) => ok(r.json?.ok, r.text));
  coming("extract_text", {}, (r) => ok(r.text.includes("Hello Fixture"), r.text));
  coming("take_snapshot", {}, (r) => ok(r.text.includes("Go"), r.text));

  network("wait_for_network_idle", "time is up: says what is still running", {
    setup: (_, page) => page.eval(`void fetch("/api/item?wait=4000&secret=1", { method: "POST" })`),
    args: { idleTime: 300, timeout: 1500 },
    expectsError: true,
    check: (r) => match(String(r.error), /1 request still running: POST http:\S+\/api\/item \(\d\.\d s\)$/),
  });
  network("wait_for_network_idle", "an event stream does not hold it up", {
    setup: (_, page) => page.eval(`new Promise((done) => { window.stream = new EventSource("/api/events"); stream.onmessage = () => done(true); })`),
    args: { idleTime: 300, timeout: 4000 },
    check: async (r, page) => {
      equal(await page.eval("stream.readyState"), 1);
      match(r.json.note, /1 request still open and not waited for: GET \S+\/api\/events .*do not end/);
    },
  });
  network("wait_for_network_idle", "a short timeout is enough for a page with a long poll", {
    setup: (_, page) => page.eval(`void fetch("/api/item?wait=30000")`),
    args: { idleTime: 300, timeout: 3000 },
    check: (r) => match(r.json.note, /not waited for: GET \S+\/api\/item .*no answer for longer than 2\.3 s/),
  });
  network("wait_for_network_idle", "long polling holds it up only for a while", {
    setup: (_, page) => page.eval(`void fetch("/api/item?wait=30000")`),
    args: { idleTime: 300, timeout: 9000 },
    check: (r) => {
      ok(r.json.elapsed >= 4000, `it did not wait: ${r.json.elapsed} ms`);
      match(r.json.note, /not waited for: GET \S+\/api\/item .*longer than 5 s/);
    },
  });

  const recording = (t, args = {}) => t.must("har_start", args);
  const stopHar = (t) => t.call("har_stop", { path: join(t.home, "tmp", "cleanup.har"), overwrite: true });
  const har = (tool, name, test) => network(tool, name, { cleanup: stopHar, ...test });
  har("har_start", "starts recording this tab", {
    check: async (_, page, t) => {
      await press(t, "get");
      await reply(page, "get");
      const { json } = await t.must("har_status");
      equal(json.recording, true);
      ok(json.entries >= 1, JSON.stringify(json).slice(0, 200));
    },
  });
  // What one session does for several tools at once. A viewport has always kept it.
  for (const [tool, args, start] of [["get_console_logs", () => ({ stop: true }), "get_console_logs"], ["har_stop", (t) => ({ path: join(t.dir, "shared.har"), overwrite: true }), "har_start"]]) {
    network(tool, "ends only the capture: emulation, throttling and rules go on until they are undone", {
      browsers: ["chrome"], // Firefox has no session to share
      setup: async (t) => {
        await t.must("emulate", { timezone: "Asia/Tokyo", network: { latencyMs: 700 } });
        await t.must("network_rules", { action: "add", rules: [{ urlPattern: "*mocked*", do: "mock", body: "MOCK" }] });
        await t.must(start, {});
      },
      args,
      check: async (_, page, t) => {
        const look = () => page.eval(`(async () => {
          const body = await (await fetch("/api/item?mocked")).text();
          const start = performance.now();
          await (await fetch("/api/item?plain")).text();
          return [Intl.DateTimeFormat().resolvedOptions().timeZone === "Asia/Tokyo", body === "MOCK", performance.now() - start > 600];
        })()`);
        deepEqual(await look(), [true, true, true]);
        await t.must("network_rules", { action: "clear" });
        await t.must("emulate", { reset: true });
        deepEqual(await look(), [false, false, false]);
      },
      cleanup: async (t) => {
        await t.call("network_rules", { action: "clear" });
        await t.call("emulate", { reset: true });
      },
    });
  }
  har("har_status", "says when nothing is recorded", { check: (r) => equal(r.json.recording, false) });
  har("har_entries", "gives the bodies", {
    setup: async (t, page) => {
      await recording(t);
      await press(t, "post");
      await reply(page, "post");
      await t.must("wait_for_request", { urlPattern: "/api/save", since: "segment", timeout: 4000 });
    },
    args: async (t) => {
      const { json } = await t.must("har_entries", { urlPattern: "/api/save" });
      return { seq: json.rows[0].seq };
    },
    check: (r) => {
      match(r.text, /\\?"pen\\?":\s*3/);
      match(r.text, /\\?"saved\\?":\s*true/);
    },
  });
  har("wait_for_request", "returns the request the click caused", {
    setup: async (t) => {
      await recording(t);
      await press(t, "slow");
    },
    args: { urlPattern: "/api/slow", timeout: 5000 },
    check: (r) => match(r.text, /"status":\s*200/),
  });
  har("har_stop", "writes a HAR with request and response", {
    setup: async (t, page) => {
      await recording(t);
      await press(t, "post");
      await reply(page, "post");
      await sleep(200);
    },
    args: (t) => ({ path: join(t.home, "tmp", "flow.har"), split: "none", overwrite: true }),
    check: (_, __, t) => {
      const { log } = JSON.parse(readFileSync(join(t.home, "tmp", "flow.har"), "utf8"));
      const entry = log.entries.find((e) => e.request.url.includes("/api/save"));
      equal(entry.request.method, "POST");
      equal(entry.request.postData.text, '{"pen":3}');
      equal(entry.response.status, 201);
      equal(entry.response.content.text, '{"saved":true}');
      ok(entry.time > 0);
    },
  });

  const rules = (name, test) => network("network_rules", name, { cleanup: (t) => t.call("network_rules", { action: "clear" }), ...test });
  const item = { urlPattern: "/api/item" };
  rules("block: the request fails and never arrives", {
    args: { action: "add", rules: [{ ...item, do: "block" }] },
    check: async (_, page, t) => {
      await press(t, "get");
      ok((await reply(page, "get")).error);
      equal(t.requests("/api/item").length, 0);
    },
  });
  for (const via of ["get", "xhr"]) {
    rules(`mock: answers ${via === "get" ? "fetch" : "XMLHttpRequest"} without the server`, {
      args: { action: "add", rules: [{ ...item, do: "mock", status: 418, headers: { "x-fixture": "mocked" }, body: '{"mock":true}' }] },
      check: async (_, page, t) => {
        await press(t, via);
        const { status, body, header } = await reply(page, via);
        deepEqual({ status, body, header }, { status: 418, body: '{"mock":true}', header: "mocked" });
        equal(t.requests("/api/item").length, 0);
      },
    });
  }
  rules("delay: the answer comes later", {
    args: { action: "add", rules: [{ ...item, do: "delay", delayMs: 700 }] },
    check: async (_, page, t) => {
      await press(t, "get");
      const { status, ms } = await reply(page, "get");
      equal(status, 200);
      ok(ms >= 650, `took ${Math.round(ms)} ms`);
    },
  });
  rules("modify: the server gets the added header", {
    args: { action: "add", rules: [{ ...item, do: "modify", setRequestHeaders: { "x-added": "yes" } }] },
    check: async (_, page, t) => {
      await press(t, "get");
      equal((await reply(page, "get")).status, 200);
      equal(t.requests("/api/item")[0].headers["x-added"], "yes");
    },
  });
  rules("clear: requests are real again", {
    setup: async (t, page) => {
      await t.must("network_rules", { action: "add", rules: [{ ...item, do: "block" }] });
      await press(t, "get");
      ok((await reply(page, "get")).error, "the rule did not block");
      await page.eval("void (replies.length = 0)");
    },
    args: { action: "clear" },
    check: async (_, page, t) => {
      await press(t, "get");
      equal((await reply(page, "get")).header, "real");
    },
  });

  // ── the console, from the page's first script on
  network("get_console_logs", "what the first script of a page writes and throws, after a reload", {
    page: "/console",
    setup: async (t, page) => {
      await t.must("get_console_logs");
      await t.must("navigate", { action: "reload" });
      await eventually(() => page.eval("window.printed?.length"), Boolean, "the page did not load again");
      await sleep(1200);
    },
    args: { limit: 100, verbose: true },
    check: async (r, page) => {
      const find = (text) => r.json.logs.filter((x) => x.text.includes(text));
      const [first] = find("first line");
      match(first?.text, /^first line 1 null undefined Array\(2\) Object TypeError: told/);
      ok(first.line === 2 && first.url.includes("/console"), JSON.stringify(first));
      equal(find("first exception")[0]?.level, "exception");
      match(find("first exception")[0].text, /^RangeError: first exception/);
      equal(find("first rejection")[0]?.level, "exception");
      equal(find("last line")[0]?.level, "warn");
      equal(find("handled here").length, 0);
      equal(find("Content Security Policy")[0]?.level, "error");
      match(find("Content Security Policy")[0].text, /picture\.png/);
      deepEqual(await page.eval("[printed[1], printed[2]]"), ["log", 0]);
    },
    cleanup: (t) => t.call("get_console_logs", { stop: true }),
  });
  network("get_console_logs", "stop: nothing more is captured, and the page has the browser's own console again", {
    browsers: ["firefox"], // Chromium repeats a page's earlier messages to each new session
    // Started and read through the other name of the tool, so that only `stop` is under test.
    run: async (t, page) => {
      const look = () => page.eval("String((window.wrappedJSObject || window).console.log)");
      const own = await look();
      await t.must("browser_console_messages");
      await press(t, "log");
      match((await t.must("browser_console_messages")).text, /fixture log/);
      const result = await t.call("get_console_logs", { stop: true, clear: true });
      await eventually(look, (now) => now === own, `not ${own}`);
      return result;
    },
    check: async (_, __, t) => {
      await press(t, "log");
      ok(!(await t.must("browser_console_messages")).text.includes("fixture log"), "still captured");
    },
    cleanup: (t) => t.call("browser_console_messages", { stop: true }).then(() => t.call("get_console_logs", { stop: true })),
  });

  const pressed = async (t, page, id) => {
    await press(t, id);
    return eventually(() => page.eval(`calls.find((c) => c.id === "${id}") || null`), Boolean, `nothing came of "${id}"`);
  };

  // ── how requests end
  network("get_network_requests", "redirects, the cache, and why requests failed", {
    setup: async (t, page) => {
      await t.must("network_rules", { action: "add", rules: [{ urlPattern: "/api/blocked", do: "block" }] });
      await t.must("get_network_requests", { clear: true }); // the tab may have rows of earlier cases
      const other = t.url("/api/item?cors", "localhost");
      await page.eval(`(async () => {
        const get = (url, init) => fetch(url, init).then((r) => r.text(), () => {});
        await get("/api/redirect");
        await get("/api/cached"); await get("/api/cached");
        await get("/api/blocked");
        await get(${JSON.stringify(other)});
        await get("http://127.0.0.1:${await freePort()}/refused");
        const stop = new AbortController();
        const slow = get("/api/item?wait=3000", { signal: stop.signal });
        await get("/api/item?id=2");
        stop.abort();
        await slow;
      })()`);
      await sleep(200);
    },
    args: { verbose: true },
    check: (r) => {
      const rows = r.json.requests.map((x) => [new URL(x.url).pathname + (new URL(x.url).search.match(/cors|wait/)?.[0] ?? ""), x.status, x.error ?? null, Boolean(x.fromCache), Boolean(x.canceled)].join(" "));
      deepEqual(rows, [
        "/api/redirect 302  false false",
        "/api/item 200  false false",
        "/api/cached 200  false false",
        "/api/cached 200  true false",
        "/api/blocked failed inspector false false",
        "/api/itemcors failed MissingAllowOriginHeader false false",
        "/refused failed net::ERR_CONNECTION_REFUSED false false",
        "/api/itemwait failed net::ERR_ABORTED false true",
        "/api/item 200  false false",
      ]);
      match(r.json.requests[0].redirectedTo, /\/api\/item\?redirected/);
    },
    cleanup: async (t) => {
      await t.call("get_network_requests", { stop: true });
      await t.call("network_rules", { action: "clear" });
    },
  });
  network("get_network_requests", "a service worker answers", {
    page: "/dialog-worker",
    setup: async (t, page) => {
      await eventually(() => page.eval("window.controlled === true || Boolean(navigator.serviceWorker.controller)"), Boolean, "no worker");
      t.undo(() => page.eval("navigator.serviceWorker.getRegistrations().then((all) => Promise.all(all.map((r) => r.unregister()))).then(() => true)"));
      await t.must("get_network_requests");
      await page.eval(`fetch("/api/from-worker").then((r) => r.text())`);
      await sleep(600);
    },
    args: { verbose: true, urlPattern: "/api/from-worker" },
    check: (r) => {
      const [row] = r.json.requests;
      deepEqual([row.status, row.fromCache], [200, true]);
      ok(row.durationMs >= 0);
    },
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });

  network("get_network_requests", "an answer that may not be read with cookies is a failure", {
    setup: async (t, page) => {
      await t.must("get_network_requests", { clear: true });
      const other = t.url("/api/open", "localhost");
      await page.eval(`(async () => { for (const credentials of ["omit", "include"]) await fetch(${JSON.stringify(other)} + "&" + credentials, { credentials }).then((r) => r.text(), () => {}); })()`);
      await sleep(500);
    },
    args: { verbose: true, urlPattern: "/api/open" },
    check: (r) => {
      deepEqual(r.json.requests.map((x) => Boolean(x.failed)), [false, true]);
      ok(/Wildcard|AllowCredentials|Cors/i.test(r.json.requests[1].error), r.json.requests[1].error);
    },
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  network("get_network_requests", "refused with cookies, then asked again without: the second is no failure", {
    setup: async (t, page) => {
      await t.must("get_network_requests", { clear: true });
      const other = t.url("/api/open?again", "localhost");
      await page.eval(`(async () => { for (const credentials of ["include", "omit"]) await fetch(${JSON.stringify(other)}, { credentials }).then((r) => r.text(), () => {}); })()`);
      await sleep(1500);
    },
    args: { verbose: true, urlPattern: "again" },
    check: (r) => {
      const [first, second] = r.json.requests;
      ok(first.failed, JSON.stringify(first));
      deepEqual([second.failed ?? false, second.uncertain ?? null, second.status], [false, null, 200]);
      ok(second.durationMs >= 0, "it has ended");
    },
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  network("get_network_requests", "a cross-site call after its preflight is a plain success", {
    setup: async (t, page) => {
      await t.must("get_network_requests", { clear: true });
      const other = t.url("/api/open?asked", "localhost");
      await page.eval(`(async () => { for (let i = 0; i < 3; i++) await (await fetch(${JSON.stringify(other)}, { headers: { "x-mine": "1" } })).text(); })()`);
      await sleep(300); // well below the time the page is given to answer
    },
    args: { verbose: true, urlPattern: "asked" },
    check: (r) => {
      const calls = r.json.requests.filter((x) => x.method === "GET");
      deepEqual(calls.map((x) => [x.status, x.failed ?? false, x.uncertain ?? null, x.durationMs >= 0]), Array(3).fill([200, false, null, true]));
      equal(r.json.requests.filter((x) => x.uncertain).length, 0);
    },
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  // Where a worker of the case before is still going away, a page can need a second try.
  const passWorker = async (page) =>
    ok(await page.eval(`(async () => {
      for (let i = 0; i < 30 && !navigator.serviceWorker.controller?.scriptURL.endsWith("/pass-worker.js"); i++) {
        (await navigator.serviceWorker.register("/pass-worker.js")).active?.postMessage("claim");
        await new Promise((done) => setTimeout(done, 100));
      }
      return navigator.serviceWorker.controller?.scriptURL.endsWith("/pass-worker.js") === true;
    })()`, { timeout: 20000 }), "no worker");
  for (const viaWorker of [false, true]) network("get_network_requests", `a call that is cancelled and repeated at once, ${viaWorker ? "through a service worker" : "to another site"}`, {
    setup: async (t, page) => {
      if (viaWorker) {
        await passWorker(page);
        t.undo(() => page.eval("navigator.serviceWorker.getRegistrations().then((all) => Promise.all(all.map((r) => r.unregister()))).then(() => true)"));
      }
      await t.must("get_network_requests", { clear: true });
      const url = viaWorker ? "/api/item?twice" : t.url("/api/open?twice", "localhost");
      equal(await page.eval(`(() => { const get = () => { const c = new AbortController(); return [c, fetch(${JSON.stringify(url)}, { signal: c.signal }).then((r) => r.text().then(() => r.status), () => 0)]; };
        const [stop, first] = get(); stop.abort(); const [, second] = get(); return Promise.all([first, second]).then(String); })()`), "0,200");
      await sleep(500);
    },
    args: { verbose: true, urlPattern: "twice" },
    check: (r) => {
      equal(r.json.requests.filter((x) => x.uncertain || x.status === "pending").length, 0);
      equal(r.json.requests.at(-1).status, 200);
    },
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  const LINES = Array.from({ length: 40 }, (_, i) => i).join();
  for (const [what, network, ms] of [["", { downloadKbps: 400 }, 0], [", with a latency longer than a page is held", { latencyMs: 3500 }, 3500]]) {
    har("har_stop", `a page that is captured, recorded and emulated at once${what}`, {
      browsers: ["firefox"],
      setup: async (t, page) => {
        await recording(t);
        await t.must("emulate", { userAgent: "Fake/1", network });
        t.undo(() => t.call("emulate", { reset: true }));
        const started = Date.now();
        await t.must("navigate", { url: t.url("/lines") });
        await eventually(() => page.eval(`[...document.querySelectorAll("p")].map((p) => p.textContent.split(":")[0]).join()`), (now) => now === LINES, "not all of the page's text, once and in order", 10000);
        ok(Date.now() - started >= ms, "no latency");
      },
      args: (t) => ({ path: join(t.dir, "both.har"), split: "none", overwrite: true }),
      check: async (_, page, t) => {
        const { log } = JSON.parse(readFileSync(join(t.dir, "both.har"), "utf8"));
        const entry = log.entries.find((e) => e.request.url.includes("/lines"));
        equal(entry.request.headers.find((h) => h.name.toLowerCase() === "user-agent").value, "Fake/1");
        deepEqual(entry.response.content.text.match(/<p>\d+/g).map((x) => x.slice(3)).join(), LINES);
      },
      cleanup: (t) => t.call("har_stop", {}),
    });
  }
  network("get_console_logs", "the first script of a captured page sees the emulated values", {
    browsers: ["firefox"],
    setup: async (t) => {
      await t.must("get_console_logs", { clear: true });
      await t.must("emulate", { userAgent: "Fake/1" });
      t.undo(() => t.call("emulate", { reset: true }));
      await t.must("navigate", { url: t.url("/lines") });
      await sleep(400);
    },
    args: { verbose: true },
    check: (r) => deepEqual(r.json.logs.map((x) => x.text).filter((x) => x.startsWith("first ")), ["first Fake/1"]),
    cleanup: (t) => t.call("get_console_logs", { stop: true }),
  });
  network("network_rules", "offline and rules on one tab: a mock still answers, the rest is offline, and each ends by itself", {
    browsers: ["firefox"],
    setup: async (t) => {
      await t.must("get_network_requests", { clear: true });
      await t.must("emulate", { userAgent: "Fake/1", network: "offline" });
      t.undo(() => t.call("emulate", { reset: true }));
    },
    args: { action: "add", rules: [{ urlPattern: "/api/mocked", do: "mock", status: 418 }, { urlPattern: "/api/item", do: "modify", setRequestHeaders: { "x-rule": "1" } }] },
    check: async (_, page, t) => {
      const get = (path) => page.eval(`fetch(${JSON.stringify(path)}).then((r) => r.status, () => "error")`);
      deepEqual([await get("/api/mocked"), await get("/api/item?off")], [418, "error"]);
      // The browser tells add-ons of a request a moment after the page has its answer.
      const failed = await eventually(async () => (await t.must("get_network_requests", { verbose: true, urlPattern: "off" })).json.requests[0], Boolean, "the request is not listed");
      equal(failed.error, "net::ERR_INTERNET_DISCONNECTED");
      await t.must("emulate", { network: { latencyMs: 1 } });
      equal(await get("/api/item?both"), 200);
      await t.must("emulate", { reset: true });
      equal(await get("/api/item?rule"), 200);
      await t.must("emulate", { userAgent: "Fake/1" });
      await t.must("network_rules", { action: "clear" });
      equal(await get("/api/item?agent"), 200);
      const sent = (part) => {
        const { headers } = t.requests("/api/item").find((x) => x.url.includes(part));
        return [headers["user-agent"] === "Fake/1", headers["x-rule"]];
      };
      deepEqual(["both", "rule", "agent"].map(sent), [[true, "1"], [false, "1"], [true, undefined]]);
      // A delay and a latency add up.
      await t.must("network_rules", { action: "add", rules: [{ urlPattern: "/api/item?slow", do: "delay", delayMs: 600 }] });
      await t.must("emulate", { network: { latencyMs: 600 } });
      const took = await page.eval(`(async () => { const at = performance.now(); await (await fetch("/api/item?slow")).text(); return performance.now() - at; })()`);
      ok(took >= 1190 && took < 3000, `${took} ms`);
      await t.must("emulate", { reset: true });
      // As in Chromium the rule's own user agent goes first.
      await t.must("network_rules", { action: "add", rules: [{ urlPattern: "/api/item", do: "modify", setRequestHeaders: { "User-Agent": "Rule/1" } }] });
      await t.must("emulate", { userAgent: "Fake/2" });
      await t.must("emulate", { reset: true });
      await t.must("emulate", { userAgent: "Fake/3" });
      equal(await get("/api/item?last"), 200);
      equal(t.requests("/api/item").find((x) => x.url.includes("last")).headers["user-agent"], "Rule/1");
    },
    cleanup: async (t) => {
      await t.call("network_rules", { action: "clear" });
      await t.call("get_network_requests", { stop: true });
    },
  });
  const FULL = [["omit", null], ["include", "refused"], ["omit", null]];
  const fullList = (rows, host) => deepEqual(
    rows.filter((x) => x.url.includes(`many-${host}`)).map((x) => [x.url.split("-").at(-1), x.uncertain ?? (x.failed ? "refused" : null)]),
    FULL,
    host,
  );
  network("get_network_requests", "a page that had loaded 250 files before the capture: only the refused call has failed", {
    page: "/many",
    setup: async (t, page) => {
      equal(await page.eval("many()", { timeout: 30000 }), 250);
      await t.must("get_network_requests", { clear: true });
      await page.eval("many()", { timeout: 30000 });
      await sleep(300); // well below the time the page is given to answer
    },
    args: { verbose: true, urlPattern: "many-" },
    check: async (r, _, t) => {
      fullList(r.json.requests, "127.0.0.1");
      ok(r.json.requests.every((x) => x.durationMs >= 0), "not all have ended");
      equal((await t.must("get_network_requests", { failedOnly: true, verbose: true })).json.requests.length, 1);
    },
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  network("get_network_requests", "a new page and its frame that load 250 files: only the refused calls have failed", {
    setup: async (t) => {
      await t.must("get_network_requests", { clear: true });
      await t.must("navigate", { url: t.url("/many?frame") });
      await eventually(() => t.page("/many?frame").eval("window.done > 0 && window.frameDone === true"), Boolean, "the files did not load", 30000);
      await sleep(300);
    },
    args: { verbose: true, urlPattern: "many-", limit: 100 },
    // Chrome does not tell of the requests of a frame of another site.
    check: (r, _, t) => ["127.0.0.1", ...(t.session.browser === "firefox" ? ["localhost"] : [])].forEach((host) => fullList(r.json.requests, host)),
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  network("get_network_requests", "what is kept of a page's requests is bounded, and gone after the capture", {
    browsers: ["firefox"],
    page: "/many",
    setup: async (t, page) => {
      await t.must("get_network_requests");
      for (let i = 0; i < 8; i++) await page.eval("many()", { timeout: 30000 });
    },
    args: { stop: true },
    check: async (_, page, t) => {
      const kept = () => t.extension(`chrome.tabs.query({}).then((tabs) => chrome.scripting.executeScript({ target: { tabId: tabs.find((x) => x.url.includes(${JSON.stringify(t.key)})).id }, func: () => __autodomHooks.records.all().length })).then(([x]) => x.result)`);
      equal(await kept(), 0);
      await page.eval("many()", { timeout: 30000 });
      equal(await kept(), 0, "it still listens");
      await t.must("get_network_requests");
      for (let i = 0; i < 8; i++) await page.eval("many()", { timeout: 30000 });
      equal(await kept(), 2000);
    },
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  network("get_network_requests", "a worker's calls to another site: those it could read are plain successes", {
    browsers: ["firefox"], // Chrome does not tell of a worker's requests
    setup: async (t, page) => {
      await t.must("get_network_requests", { clear: true });
      const got = [];
      for (const how of ["fetch", "xhr"]) for (const cookies of [false, true]) {
        const url = t.url(`/api/open?worker-${how}-${cookies}`, "localhost");
        got.push(await page.eval(`new Promise((done) => { const w = new Worker("/calls-worker.js"); w.onmessage = (e) => done(e.data); w.postMessage(${JSON.stringify([url, how, cookies])}); })`));
      }
      deepEqual(got, [200, 0, 200, 0]);
      await sleep(1500);
    },
    args: { verbose: true, urlPattern: "worker-" },
    check: async (r, _, t) => {
      // Firefox does not say of the last one that the worker was refused the answer.
      deepEqual(r.json.requests.map((x) => (x.uncertain ? "uncertain" : x.failed ? "failed" : x.status)), [200, "failed", 200, "uncertain"]);
      equal((await t.must("get_network_requests", { failedOnly: true, verbose: true, urlPattern: "worker-" })).json.requests.length, 2);
    },
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  network("get_network_requests", "plain http: calls to another site are told apart there too", {
    browsers: ["firefox"],
    setup: async (t) => {
      const [here, there] = PLAIN_HOSTS;
      await t.must("navigate", { url: t.url("/network", here) });
      await t.must("get_network_requests", { clear: true });
      const got = await t.page(t.key).eval(`(async () => {
        const url = (path, name) => ${JSON.stringify(t.url("/", there))}.replace("/?", path + "?plain-" + name + "&");
        const get = (path, name, init) => fetch(url(path, name), init).then((r) => r.text().then(() => r.type), () => "error");
        const worker = (name, how, cookies) => new Promise((done) => { const w = new Worker("/calls-worker.js"); w.onmessage = (e) => done(e.data ? "cors" : "error"); w.postMessage([url("/api/open", name), how, cookies]); });
        const include = { credentials: "include" }, post = { method: "POST", body: "a" }, quiet = { mode: "no-cors" };
        let wait = 3500; // Firefox 153 never ends some of these; all four fit into the driver's time limit
        const quietly = (path, name, init) => Promise.race([get(path, name, init), new Promise((done) => setTimeout(() => { wait = 1000; done("never"); }, wait))]);
        return [
          await get("/api/open", "good"), await get("/api/open", "cookies", include), await get("/api/item", "missing"), await get("/api/item", "posted", post),
          await new Promise((done) => { const x = new XMLHttpRequest(); x.open("POST", url("/api/item", "xhrposted")); x.onloadend = () => done(x.status ? "cors" : "error"); x.send("a"); }),
          await get("/api/open", "asked", { headers: { "x-mine": "1" } }),
          await worker("workerfetch", "fetch", false), await worker("workerxhr", "xhr", false),
          await quietly("/api/item", "quiet", quiet), await quietly("/picture.png", "quietpost", { ...post, ...quiet }), await quietly("/api/item", "quietjson", { ...post, ...quiet }), await quietly("/api/open", "quietempty&empty", { ...post, ...quiet }),
          await new Promise((done) => { const i = new Image(); i.onload = () => done("picture"); i.onerror = () => done("error"); i.src = url("/picture.png", "picture"); }),
        ].join();
      })()`);
      const names = ["good", "cookies", "missing", "posted", "xhrposted", "asked", "workerfetch", "workerxhr", "quiet", "quietpost", "quietjson", "quietempty", "picture"];
      // A fault of Firefox 153, also without AutoDOM. The other calls are checked all the same.
      t.stuck = /^Firefox\/153\b/.test(t.session.driver.version) ? names.filter((name, i) => name.startsWith("quiet") && got.split(",")[i] === "never") : [];
      equal(got.split(",").map((type, i) => (t.stuck.includes(names[i]) ? "opaque" : type)).join(), "cors,error,error,error,error,cors,cors,cors,opaque,opaque,opaque,opaque,picture");
      await sleep(1500);
    },
    args: { verbose: true, urlPattern: "plain-" },
    check: (r, _, t) => {
      const good = t.session.site.requests.findLast((x) => x.url.includes("plain-good"));
      deepEqual([good.headers["sec-fetch-mode"], good.headers.origin?.split(":")[1]], [undefined, `//${PLAIN_HOSTS[0]}`], "this host is trusted: the case shows nothing");
      const rows = r.json.requests.filter((x) => x.method !== "OPTIONS").map((x) => [/plain-(\w+)/.exec(x.url)[1], x.uncertain ? "uncertain" : x.failed ? "failed" : "ok"]);
      // This one is refused. Now and then Firefox says so itself, with an error in place of an end.
      const posted = rows.find(([name]) => name === "posted");
      if (posted?.[1] === "failed") posted[1] = "uncertain";
      const ended = (all) => Object.fromEntries(all.filter(([name]) => !t.stuck.includes(name)));
      deepEqual(ended(rows), ended(Object.entries({
        good: "ok", cookies: "failed", missing: "failed", xhrposted: "failed", asked: "ok", workerfetch: "ok", workerxhr: "ok", quiet: "ok", quietpost: "ok", picture: "ok",
        // Firefox does not say whether the page asked to read these, and no content reached it:
        // it keeps JSON from a page that did not.
        posted: "uncertain", quietjson: "uncertain", quietempty: "uncertain",
      })));
      if (t.stuck.length) throw Object.assign(new Error(`Firefox 153 itself never ends a no-cors request for text or JSON to another website over http: ${t.stuck.join(", ")}. The other calls are right`), { limitation: true });
    },
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  network("get_network_requests", "plain http: a call to the page's own site that sends no referrer is a success", {
    browsers: ["firefox"],
    setup: async (t) => {
      await t.must("navigate", { url: t.url("/network", PLAIN_HOSTS[0]) });
      await t.must("get_network_requests", { clear: true });
      equal(await t.page(t.key).eval(`(async () => { const out = []; for (const method of ["POST", "PUT", "DELETE"]) out.push((await fetch("/api/save?mine-" + method, { method, mode: "same-origin", referrerPolicy: "no-referrer", headers: { "content-type": "application/json" }, body: "{}" })).status); return out.join(); })()`), "201,201,201");
      await sleep(1500);
    },
    args: { verbose: true, urlPattern: "mine-" },
    check: (r, _, t) => {
      deepEqual(t.session.site.requests.filter((x) => x.url.includes("mine-")).slice(-3).map((x) => x.headers.origin), ["null", "null", "null"], "the case shows nothing");
      deepEqual(r.json.requests.map((x) => x.uncertain ?? x.error ?? x.status), [201, 201, 201]);
    },
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  network("get_network_requests", "a worker's refused call beside a good one of the page to the same address", {
    browsers: ["firefox"],
    setup: async (t, page) => {
      await t.must("get_network_requests", { clear: true });
      const url = t.url("/api/open?beside", "localhost");
      equal(await page.eval(`Promise.all([
        fetch(${JSON.stringify(url)}).then((r) => r.status),
        new Promise((done) => { const w = new Worker("/calls-worker.js"); w.onmessage = (e) => done(e.data); w.postMessage([${JSON.stringify(url)}, "xhr", true]); }),
      ]).then(String)`), "200,0");
      await sleep(1500);
    },
    args: { verbose: true, urlPattern: "beside" },
    check: (r) => deepEqual(r.json.requests.map((x) => (x.uncertain ? "uncertain" : x.failed ? "failed" : "ok")).sort(), ["ok", "uncertain"]),
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  network("get_network_requests", "a stylesheet of another site, with and without cookies", {
    browsers: ["firefox"],
    setup: async (t, page) => {
      await t.must("get_network_requests", { clear: true });
      const [good, refused] = ["anonymous", "use-credentials"].map((how) => t.url(`/api/open?css&sheet-${how}`, "localhost"));
      equal(await page.eval(`(async () => { const out = []; for (const [url, how] of [[${JSON.stringify(refused)}, "use-credentials"], [${JSON.stringify(good)}, "anonymous"]]) {
        const l = document.createElement("link"); l.rel = "stylesheet"; l.crossOrigin = how; l.href = url;
        out.push(await new Promise((done) => { l.onload = () => done("load"); l.onerror = () => done("error"); document.head.append(l); }), getComputedStyle(document.body).textIndent);
      } return out.join(); })()`), "load,0px,load,7px", "the refused one is loaded, but not applied");
      await sleep(1500);
    },
    args: { verbose: true, urlPattern: "sheet-" },
    check: (r) => deepEqual(r.json.requests.map((x) => (x.uncertain ? "uncertain" : x.failed ? "failed" : "ok")), ["failed", "ok"]),
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  network("network_rules", "a rule on Origin: calls are judged as Firefox judges them", {
    browsers: ["firefox"],
    setup: (t) => t.must("get_network_requests", { clear: true }),
    args: { action: "add", rules: [
      { urlPattern: "judged-gone", do: "modify", removeRequestHeaders: ["Origin"] },
      { urlPattern: "judged-other", do: "modify", setRequestHeaders: { Origin: "https://partner.test" } },
    ] },
    check: async (_, page, t) => {
      const got = [];
      for (const [path, name] of [["/api/item", "gone"], ["/api/open?mirror", "other"], ["/api/open?mirror", "plain"]]) {
        const url = t.url(`${path}${path.includes("?") ? "&" : "?"}judged-${name}`, "localhost");
        got.push(await page.eval(`fetch(${JSON.stringify(url)}).then((r) => String(r.status), () => "error")`));
      }
      deepEqual(got, ["error", "error", "200"]);
      equal(t.session.site.requests.find((x) => x.url.includes("judged-other")).headers.origin, "https://partner.test");
      await sleep(300);
      const { json } = await t.must("get_network_requests", { verbose: true, urlPattern: "judged-" });
      deepEqual(json.requests.map((x) => x.error ?? x.status), ["MissingAllowOriginHeader", "AllowOriginMismatch", 200]);
    },
    cleanup: async (t) => {
      await t.call("network_rules", { action: "clear" });
      await t.call("get_network_requests", { stop: true });
    },
  });
  network("get_network_requests", "a page that is left at once: its last calls are told apart", {
    browsers: ["firefox"],
    setup: async (t, page) => {
      await t.must("get_network_requests", { clear: true });
      const [omit, include] = ["omit", "include"].map((how) => t.url(`/api/open?wait=500&left-${how}`, "localhost"));
      await page.eval(`(() => { fetch(${JSON.stringify(omit)}, { keepalive: true, credentials: "omit" }); fetch(${JSON.stringify(include)}, { keepalive: true, credentials: "include" }).catch(() => {}); location.href = "/second"; return true; })()`);
      await sleep(2500);
    },
    args: { verbose: true, urlPattern: "left-" },
    check: (r) => deepEqual(r.json.requests.map((x) => (x.uncertain ? "uncertain" : x.failed ? "failed" : x.status)), [200, "failed"]),
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  network("get_network_requests", "another host of the same site: with and without cookies, also an empty answer", {
    browsers: ["firefox"],
    setup: async (t) => {
      await t.must("navigate", { url: t.url("/api/cookie", "api.shop.localhost") });
      await t.must("navigate", { url: t.url("/network", "www.shop.localhost") });
      await t.must("get_network_requests", { clear: true });
      const got = await t.page(t.key).eval(`(async () => { const out = []; for (const method of ["GET", "HEAD"]) for (const credentials of ["omit", "include"]) out.push(await fetch(${JSON.stringify(t.url("/api/open?host-", "api.shop.localhost"))} + method + credentials, { method, credentials }).then((r) => r.text().then(() => r.status), () => 0)); return out.join(); })()`);
      equal(got, "200,0,200,0");
      await sleep(1500);
    },
    args: { verbose: true, urlPattern: "host-" },
    check: (r) => deepEqual(r.json.requests.map((x) => (x.uncertain ? "uncertain" : x.failed ? "failed" : x.status)), [200, "failed", 200, "failed"]),
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  network("get_network_requests", "a picture of another site that a service worker fetched is no failure", {
    setup: async (t, page) => {
      await passWorker(page);
      t.undo(() => page.eval("navigator.serviceWorker.getRegistrations().then((all) => Promise.all(all.map((r) => r.unregister()))).then(() => true)"));
      await t.must("get_network_requests", { clear: true });
      const other = t.url("/picture.png?theirs", "localhost");
      equal(await page.eval(`new Promise((done) => { const i = new Image(); i.onload = () => done("loaded"); i.onerror = () => done("failed"); i.src = ${JSON.stringify(other)}; })`), "loaded");
      await sleep(600);
    },
    args: { verbose: true, urlPattern: "theirs" },
    check: async (r, _, t) => {
      ok(r.json.requests.length, "it was not seen");
      equal(r.json.requests.filter((x) => x.durationMs >= 0).length, r.json.requests.length);
      deepEqual((await t.must("get_network_requests", { failedOnly: true, verbose: true, urlPattern: "theirs" })).json.requests, []);
    },
    cleanup: (t) => t.call("get_network_requests", { stop: true }),
  });
  network("network_rules", "clear while the page is in an endless loop: the tab can be left", {
    browsers: ["firefox"],
    page: "/busy",
    alone: true,
    setup: async (t, page) => {
      await t.must("network_rules", { action: "add", rules: [{ urlPattern: "/api/", do: "mock" }, { urlPattern: "/second", do: "modify", setRequestHeaders: { "x-rule": "1" } }] });
      await page.eval(`fetch("/api/item").then(() => true, () => true)`);
      equal(t.requests("/api/item").length, 0, "the rules do not work");
    },
    run: async (t) => {
      const [tabId] = await t.extension(`chrome.tabs.query({}).then((tabs) => tabs.filter((x) => x.url.includes(${JSON.stringify(t.key)})).map((x) => x.id))`);
      // Started by a script of the add-on: one of Marionette's does not hold up the next.
      await t.extension(`chrome.scripting.executeScript({ target: { tabId: ${tabId} }, world: "MAIN", func: () => spin(9000) }).then(() => true)`);
      const started = Date.now();
      const result = await t.call("network_rules", { action: "clear" });
      ok(Date.now() - started < 4000, `clear took ${Date.now() - started} ms`);
      await t.extension(`chrome.tabs.update(${tabId}, { url: ${JSON.stringify(t.url("/second"))} }).then(() => true)`);
      await eventually(() => t.requests("/second").length, Boolean, "the next page was not asked for");
      ok(Date.now() - started < 8500, "the tab was left only when the loop was over");
      return result;
    },
    check: (_, __, t) => equal(t.requests("/second")[0].headers["x-rule"], undefined),
  });
  const wake = `const { extension } = WebExtensionPolicy.getByID(${JSON.stringify(FIREFOX_ID)});`;
  const stopBackground = async (t) => {
    await t.session.driver.privileged(`${wake} await extension.terminateBackground({ disableResetIdleForTest: true });`);
  };
  network("get_console_logs", "Firefox stopped the background page: the page gets its own console back", {
    browsers: ["firefox"],
    alone: true,
    check: async (_, page, t) => {
      const look = () => page.eval("String((window.wrappedJSObject || window).console.log)");
      const own = "function log() {\n    [native code]\n}";
      notEqual(await look(), own);
      await stopBackground(t);
      await page.eval("void document.getElementById('log').click()");
      await eventually(look, (now) => now === own, `not ${own}`, 8000);
    },
  });
  network("har_start", "Firefox stopped the background page: a response being recorded still reaches the page whole", {
    browsers: ["firefox"],
    alone: true,
    check: async (_, page, t) => {
      await page.eval(`void fetch("/pieces").then((r) => r.text()).then((text) => (document.title = text.length + text.slice(-3)))`);
      await sleep(700);
      equal((await t.must("har_status")).json.inFlight, 1, "it is not being recorded");
      await stopBackground(t);
      await titled(page, "10043END");
    },
  });
  network("get_console_logs", "what a page says as it is left is not shown under the next site", {
    page: "/leaving",
    setup: async (t) => {
      await t.must("get_console_logs");
      await sleep(300); // the frame is in full flow
      await t.must("navigate", { url: t.url("/console", t.session.browser === "chrome" ? "localhost" : "a.localhost") });
      await sleep(1200);
    },
    args: { limit: 200, verbose: true },
    check: (r) => {
      const texts = r.json.logs.map((x) => x.text);
      ok(texts.some((x) => x.startsWith("first line")), `the new page's first line is missing: ${texts.join("; ").slice(0, 200)}`);
      equal(texts.filter((x) => x.includes("secret")).length, 0);
    },
    cleanup: (t) => t.call("get_console_logs", { stop: true }),
  });

  network("get_console_logs", "a page that has locked its console: the logs say so", {
    browsers: ["firefox"],
    setup: (_, page) => page.eval("void Object.freeze((window.wrappedJSObject || window).console)"),
    args: { verbose: true },
    check: (r) => match(r.json.logs[0].text, /cannot be captured, because the page has locked it/),
    cleanup: (t) => t.call("get_console_logs", { stop: true }),
  });
  network("network_rules", "a page that takes no scripts: an error, and no rule is applied", {
    browsers: ["firefox"],
    page: undefined,
    alone: true,
    run: async (t) => {
      await t.must("navigate", { url: t.url("/network") });
      const [tabId] = await t.extension(`chrome.tabs.query({}).then((tabs) => tabs.filter((x) => x.url.includes(${JSON.stringify(t.key)})).map((x) => x.id))`);
      await t.extension(`chrome.tabs.update(${tabId}, { url: ${JSON.stringify(t.url("/basic", RESTRICTED_HOST))} }).then(() => true)`);
      await sleep(800);
      return t.call("network_rules", { action: "add", rules: [{ urlPattern: "/api/", do: "mock" }, { urlPattern: "/picture", do: "block" }] });
    },
    expectsError: true,
    check: async (r, _, t) => {
      match(String(r.error), /takes no scripts/);
      deepEqual((await t.must("network_rules", { action: "list" })).json.rules, []);
    },
  });

  // ── recordings
  har("har_stop", "a page that a service worker answers: later requests belong to it", {
    setup: async (t, page) => {
      await page.eval(`navigator.serviceWorker.register("/pages-worker.js").then(() => new Promise((done) => { if (navigator.serviceWorker.controller) done(); else navigator.serviceWorker.oncontrollerchange = done; })).then(() => true)`);
      t.undo(() => page.eval("navigator.serviceWorker.getRegistrations().then((all) => Promise.all(all.map((r) => r.unregister()))).then(() => true)"));
      await recording(t);
      await t.must("navigate", { url: t.url("/network?from=worker") });
      await sleep(800);
    },
    args: (t) => ({ path: join(t.dir, "worker.har"), split: "none", overwrite: true }),
    check: (_, __, t) => {
      const { log } = JSON.parse(readFileSync(join(t.dir, "worker.har"), "utf8"));
      const [own, after] = ["from=worker", "/api/item?after"].map((part) => log.entries.find((e) => e.request.url.includes(part)));
      equal(own?.response.status, 200, JSON.stringify(own?.response));
      equal(own._resourceType, "Document");
      equal(log.pages.find((p) => p.id === after.pageref).title, own.request.url);
      equal(own.pageref, after.pageref);
    },
  });
  for (const mocked of [false, true]) har("har_stop", `${mocked ? "mocked: " : ""}no password is kept, however the page spells Content-Type`, {
    page: "/csp-network",
    setup: async (t, page) => {
      await recording(t);
      if (mocked) await t.must("network_rules", { action: "add", rules: [{ urlPattern: "/api/save", do: "mock", status: 201 }] });
      await pressed(t, page, "oddlogin");
      await sleep(200);
      await t.must("network_rules", { action: "clear" });
    },
    args: (t) => ({ path: join(t.dir, "odd.har"), split: "none", overwrite: true }),
    check: (_, __, t) => {
      const text = readFileSync(join(t.dir, "odd.har"), "utf8");
      deepEqual(JSON.parse(text).log.entries.map((e) => e.request.postData.text), ["user=ada&password=REDACTED", '{"password":"REDACTED"}']);
      ok(!text.includes("hunter2"));
    },
  });
  har("har_stop", "a mocked form keeps no password either", {
    page: "/csp-network",
    setup: async (t, page) => {
      await recording(t);
      await t.must("network_rules", { action: "add", rules: [{ urlPattern: "/api/save", do: "mock", status: 201 }] });
      await pressed(t, page, "login");
      await pressed(t, page, "xhrlogin");
      await t.must("network_rules", { action: "clear" });
    },
    args: (t) => ({ path: join(t.dir, "form.har"), split: "none", overwrite: true }),
    check: (_, __, t) => {
      const text = readFileSync(join(t.dir, "form.har"), "utf8");
      deepEqual(JSON.parse(text).log.entries.map((e) => e.request.postData?.text), Array(2).fill("user=ada&password=REDACTED"));
      ok(!text.includes("hunter2"));
    },
  });
  har("har_entries", "an event stream reaches the page piece by piece, and is recorded", {
    page: "/csp-network",
    setup: async (t, page) => {
      await recording(t);
      const { times } = await pressed(t, page, "stream");
      ok(times.at(-1) - times[0] >= 250, `the pieces came at ${times}`);
      await t.must("wait_for_request", { urlPattern: "/api/stream", since: "segment", timeout: 4000 });
    },
    args: async (t) => ({ seq: (await t.must("har_entries", { urlPattern: "/api/stream" })).json.rows[0].seq }),
    check: (r) => equal(r.json.rows[0].responseBody, "data: 1\n\ndata: 2\n\ndata: 3\n\ndata: 4\n\n"),
  });
  har("har_stop", "a large body is cut and marked, and a password is not kept", {
    page: "/csp-network",
    setup: async (t, page) => {
      await recording(t, { maxBodyBytes: 1024 * 1024 });
      await page.eval(`fetch("/api/big").then((r) => r.text()).then((text) => text.length)`);
      await pressed(t, page, "login");
      await t.must("wait_for_request", { urlPattern: "/api/big", since: "segment", timeout: 6000 });
    },
    args: (t) => ({ path: join(t.dir, "big.har"), split: "none", overwrite: true }),
    check: (_, __, t) => {
      const text = readFileSync(join(t.dir, "big.har"), "utf8");
      const { entries } = JSON.parse(text).log;
      const { content } = entries.find((e) => e.request.url.includes("/api/big")).response;
      equal(content.text.length, 1024 * 1024);
      match(content.comment, /^Body truncated to 1048576/);
      match(entries.find((e) => e.request.url.includes("/api/save")).request.postData.text, /user=ada&password=REDACTED/);
      ok(!text.includes("hunter2"));
    },
  });

  // ── rules
  const strictMock = { ...item, do: "mock", status: 418, headers: { "x-fixture": "mocked" }, json: { mock: [1, 2] } };
  for (const via of ["fetch", "xhr"]) {
    rules(`mock: ${via} on a page with default-src 'self', also after a reload`, {
      page: "/csp-network",
      args: { action: "add", rules: [strictMock] },
      check: async (_, page, t) => {
        const look = async () => {
          const { status, header, body, seen } = await pressed(t, page, via);
          deepEqual({ status, header, body }, { status: 418, header: "mocked", body: { mock: [1, 2] } });
          if (via === "xhr") equal(seen, "readystatechange1,loadstart1,readystatechange2,readystatechange3,progress3,readystatechange4,load4,loadend4");
        };
        await look();
        await t.must("navigate", { action: "reload" });
        await look();
        equal(t.requests("/api/item").length, 0);
      },
    });
  }
  rules("mock: a recording shows it like a request, with the rule", {
    page: "/csp-network",
    setup: (t) => recording(t),
    args: { action: "add", rules: [strictMock] },
    check: async (_, page, t) => {
      await pressed(t, page, "fetch");
      const { json } = await t.must("har_entries", { urlPattern: "/api/item" });
      equal(json.rows.length, 1);
      equal(json.rows[0].status, 418);
      deepEqual((await t.must("har_entries", { seq: json.rows[0].seq })).json.rows[0].responseBody, '{"mock":[1,2]}');
      await stopHar(t);
      const { log } = JSON.parse(readFileSync(join(t.home, "tmp", "cleanup.har"), "utf8"));
      deepEqual(log.entries.find((e) => e.request.url.includes("/api/item"))._autodom.intercept, { rule: "r1", do: "mock" });
    },
  });
  const inFirefox = { browsers: ["firefox"], page: "/csp-network" };
  for (const [what, id, urlPattern, path, type] of [
    ["a picture", "image", "/picture.png", "/picture.png", "Image"],
    ["a synchronous XMLHttpRequest", "sync", "/api/item", "/api/item", "XHR"],
  ]) {
    rules(`mock: ${what} is cancelled, and the rule says so`, {
      ...inFirefox,
      args: { action: "add", rules: [{ urlPattern, do: "mock", body: "x" }] },
      check: async (_, page, t) => {
        const { loaded, error } = await pressed(t, page, id);
        ok(loaded === false || error, "the page got an answer");
        equal(t.requests(path).length, 0);
        const [rule] = (await t.must("network_rules", { action: "list" })).json.rules;
        equal(rule.hits, 1);
        match(rule.notDelivered, new RegExp(`^network_rules mock of ${type} is not possible in Firefox: \\S`));
      },
    });
  }
  for (const [name, rule, what] of [
    ["resourceType Fetch", { ...item, resourceType: "Fetch", do: "block" }, "network_rules resourceType Fetch"],
    ["mock with Set-Cookie", { ...item, do: "mock", headers: { "Set-Cookie": "a=1" } }, "network_rules mock with Set-Cookie"],
    ["mock with a redirect", { ...item, do: "mock", status: 302, headers: { Location: "/second" } }, "network_rules mock with status 302"],
    ["mock of a type", { ...item, resourceType: "Image", do: "mock" }, "network_rules mock of Image"],
  ]) rules(name, { ...inFirefox, args: { action: "add", rules: [rule] }, firefox: notInFirefox(what) });
  rules("times: only so many requests", {
    page: "/csp-network",
    args: { action: "add", rules: [{ ...strictMock, times: 1 }] },
    check: async (_, page, t) => {
      equal((await pressed(t, page, "fetch")).status, 418);
      await page.eval("void ((window.wrappedJSObject || window).calls.length = 0)");
      equal((await pressed(t, page, "fetch")).status, 200);
      equal(t.requests("/api/item").length, 1);
    },
  });
  rules("remove: only the rule that is named goes", {
    page: "/csp-network",
    setup: (t) => t.must("network_rules", { action: "add", rules: [{ ...strictMock, id: "gone" }, { ...item, id: "stays", do: "modify", setRequestHeaders: { "x-added": "yes" }, removeRequestHeaders: ["X-Mine"] }] }),
    args: { action: "remove", ids: ["gone"] },
    check: async (r, page, t) => {
      deepEqual(r.json.rules.map((rule) => rule.id), ["stays"]);
      equal((await pressed(t, page, "fetch")).status, 200);
      const [{ headers }] = t.requests("/api/item");
      deepEqual([headers["x-added"], headers["x-mine"]], ["yes", undefined]);
    },
  });
  network("finish_session", "ends the rules of a tab the user keeps", {
    page: undefined,
    run: async (t) => {
      const url = t.url("/csp-network");
      const tabId = await t.extension(`chrome.tabs.create({ url: ${JSON.stringify(url)}, active: false }).then((tab) => tab.id)`);
      t.undo(() => t.extension(`chrome.tabs.remove(${tabId}).then(() => true)`));
      const page = t.page(t.key);
      await eventually(() => page.eval("Boolean(document.getElementById('login')) && document.readyState === 'complete'").catch(() => false), Boolean, "the page did not load");
      await t.must("pin_tab", { tabId });
      await t.must("network_rules", { action: "add", rules: [strictMock] });
      equal((await pressed(t, page, "fetch")).status, 418);
      return t.call("finish_session", {});
    },
    check: async (_, page, t) => {
      await page.eval("void ((window.wrappedJSObject || window).calls.length = 0, document.getElementById('fetch').click())");
      equal((await eventually(() => page.eval("calls[0] || null"), Boolean, "no reply")).status, 200);
      equal(t.requests("/api/item").length, 1);
    },
  });
  network("wait_for_request", "resourceType Fetch", {
    ...inFirefox,
    args: { urlPattern: "/api/item", resourceType: "Fetch", timeout: 500 },
    firefox: notInFirefox("wait_for_request resourceType Fetch"),
  });

  for (const tool of ["browser_fetch_raw", "fetch_page_source"]) {
    network(tool, "fetches with the browser's cookies", {
      setup: (_, page) => page.eval(`void (document.cookie = "session=abc; path=/")`),
      args: (t) => ({ url: t.url("/api/item?id=9") }),
      check: (r, _, t) => {
        match(r.text, /pen/);
        match(t.requests("/api/item").at(-1).headers.cookie || "", /session=abc/);
      },
      // The normal login must not be used, and that of the window cannot be.
      incognito: {
        check: async (r, _, t) => {
          match(r.text, /pen/);
          match(r.json.note, /Fetched without cookies/);
          equal(t.requests("/api/item").at(-1).headers.cookie, undefined);
          match(String((await t.call(tool, { url: t.url("/api/item?id=9"), credentials: "include" })).error), /cannot send that window's cookies/);
        },
      },
    });
  }
  network("verify_artifact_counts", "reads a payload", { args: (t) => ({ url: t.url("/api/item?id=9"), includeText: true }), check: (r, _, t) => {
      equal(r.json.status, 200);
      equal(t.requests("/api/item").length, 1);
    },
  });
}

// ─── emulation ───────────────────────────────────────────────
{
  const emulation = inGroup("emulation", { page: "/device" });
  const reset = { cleanup: (t) => t.call("emulate", { reset: true }) };
  const size = (page) => page.eval("[innerWidth, innerHeight]");
  const becomes = (page, expected) => eventually(() => size(page), (now) => String(now) === String(expected), `not ${expected.join("×")}`);
  const media = (query) => `matchMedia("${query}").matches`;

  emulation("set_viewport", "sets the exact inner size", { ...reset, args: { width: 375, height: 667 }, check: (_, page) => becomes(page, [375, 667]) });
  // Where the test's tab is, and the user's window: the one that has the focus.
  const places = (t) => t.extension(`(async () => {
    const all = await chrome.windows.getAll({ populate: true });
    const tab = all.flatMap((w) => w.tabs).find((x) => x.url?.includes(${JSON.stringify(t.key)}));
    const user = await chrome.windows.getLastFocused();
    const group = tab && tab.groupId >= 0 ? await chrome.tabGroups.get(tab.groupId) : null;
    return { user: { id: user.id, type: user.type, width: user.width, height: user.height }, windows: all.length, tab: tab ? { windowId: tab.windowId, group: group?.title } : null };
  })()`);
  emulation("set_viewport", "the user's window keeps its size and the focus, and reset puts the tab back into its group", {
    ...reset,
    setup: async (t, page) => void (t.session.state.before = { ...(await places(t)), size: await size(page) }),
    args: { width: 420, height: 640 },
    check: async (_, page, t) => {
      const { before } = t.session.state;
      match(String(before.tab.group), /^127\.0\.0\.1 · [0-9a-f]{4}/); // the session's own group
      await becomes(page, [420, 640]);
      deepEqual((await places(t)).user, before.user);
      await t.must("navigate", { url: t.url("/device?again") });
      await becomes(t.page("/device?again"), [420, 640]);
      await t.must("emulate", { reset: true });
      deepEqual({ ...(await places(t)), size: before.size }, before);
      // Chrome gives a tab that is not shown its size back only when it is shown.
      if (t.browser === "firefox") await becomes(t.page("/device?again"), before.size);
    },
  });
  emulation("emulate", "viewport: closing the tab leaves nothing behind", {
    alone: true,
    setup: async (t) => void (t.session.state.before = await places(t)),
    args: { viewport: { width: 420, height: 640 } },
    check: async (_, page, t) => {
      await becomes(page, [420, 640]);
      const { json } = await t.must("list_tabs", { all: true });
      await t.must("close_tab", { tabId: json.tabs.find((x) => x.url.includes(t.key)).id });
      const { user, windows } = t.session.state.before;
      deepEqual(await places(t), { user, windows, tab: null });
    },
  });
  emulation("emulate", "viewport", { ...reset, args: { viewport: { width: 400, height: 700 } }, check: (_, page) => becomes(page, [400, 700]) });
  emulation("emulate", "viewport: deviceScaleFactor", {
    ...reset,
    args: { viewport: { width: 400, height: 700, deviceScaleFactor: 3 } },
    check: async (_, page) => equal(await page.eval("devicePixelRatio"), 3),
    firefox: notInFirefox("emulate", "viewport.deviceScaleFactor"),
  });
  emulation("emulate", "viewport: isMobile", {
    ...reset,
    args: { viewport: { width: 400, height: 700, isMobile: true } },
    // Only a mobile browser follows the page's <meta name="viewport" content="width=600">.
    check: (_, page) => eventually(() => page.eval("document.documentElement.clientWidth"), (w) => w === 600, "the page is not 600 px wide"),
    firefox: notInFirefox("emulate", "viewport.isMobile"),
  });
  emulation("emulate", "userAgent: header and navigator", {
    ...reset,
    args: { userAgent: "FixtureAgent/1.0" },
    check: async (_, page, t) => {
      await t.must("navigate", { url: t.url("/device?again") });
      equal(await t.page("/device?again").eval("navigator.userAgent"), "FixtureAgent/1.0");
      equal(t.requests("/device").at(-1).headers["user-agent"], "FixtureAgent/1.0");
    },
  });
  for (const path of ["/device?next", "/csp?next"]) {
    emulation("emulate", `userAgent: before the first script of ${path.split("?")[0]}, and gone after reset`, {
      ...reset,
      args: { userAgent: "FixtureAgent/1.0" },
      check: async (_, page, t) => {
        equal(await page.eval("navigator.userAgent"), "FixtureAgent/1.0", "in the page that was open");
        await t.must("navigate", { url: t.url(path) });
        equal(await t.page(path).eval("firstAgent"), "FixtureAgent/1.0");
        await t.must("emulate", { reset: true });
        notEqual(await t.page(path).eval("navigator.userAgent"), "FixtureAgent/1.0");
        await t.must("navigate", { url: t.url(`${path}2`) });
        notEqual(await t.page(`${path}2`).eval("firstAgent"), "FixtureAgent/1.0");
        notEqual(t.requests(path.split("?")[0]).at(-1).headers["user-agent"], "FixtureAgent/1.0");
      },
    });
  }
  emulation("emulate", "one option it cannot do: it is named, and no other is applied", {
    browsers: ["firefox"],
    expectsError: true,
    args: { userAgent: "FixtureAgent/1.0", viewport: { width: 400, height: 700 }, network: "offline", timezone: "Asia/Tokyo" },
    check: async (r, page) => {
      match(String(r.error), /^emulate timezone is not possible in Firefox: \S/);
      notEqual(await page.eval("navigator.userAgent"), "FixtureAgent/1.0");
      notEqual(await page.eval("innerWidth"), 400);
      equal(await page.eval(`fetch("/api/item").then(() => "online", () => "offline")`), "online");
    },
  });
  emulation("emulate", "network: a preset", {
    ...reset,
    args: { network: "slow-3g" },
    check: async (_, page) => {
      const ms = await page.eval(`(async () => { const at = performance.now(); await (await fetch("/api/item")).text(); return performance.now() - at; })()`);
      ok(ms >= 1900, `took ${Math.round(ms)} ms`);
    },
    firefox: notInFirefox("emulate", 'network "slow-3g"'),
  });
  emulation("emulate", "network: download speed", {
    ...reset,
    args: { network: { downloadKbps: 400 } },
    check: async (_, page) => {
      const [ms, bytes] = await page.eval(`(async () => { const at = performance.now(); const { byteLength } = await (await fetch("/api/bytes?n=50000")).arrayBuffer(); return [performance.now() - at, byteLength]; })()`);
      equal(bytes, 50000);
      ok(ms >= 600, `50 kB at 400 kbit/s took ${Math.round(ms)} ms`);
    },
  });
  emulation("emulate", "network: online again after reset", {
    setup: async (t, page) => {
      await t.must("emulate", { network: "offline" });
      equal(await page.eval("navigator.onLine"), false);
    },
    args: { reset: true },
    check: async (_, page) => {
      equal(await page.eval("navigator.onLine"), true);
      equal(await page.eval(`fetch("/api/item").then(() => "online", () => "offline")`), "online");
    },
  });
  emulation("emulate", "network: offline", {
    ...reset,
    args: { network: "offline" },
    check: async (_, page, t) => {
      equal(await page.eval(`fetch("/api/item").then(() => "online", () => "offline")`), "offline");
      equal(t.requests("/api/item").length, 0);
    },
  });
  for (const waitUntil of ["load", "none"]) {
    emulation("navigate", `offline, waitUntil ${waitUntil}: does not say that the page has loaded`, {
      browsers: ["firefox"], // Chrome shows a page of its own at the new address
      expectsError: true,
      setup: (t) => t.must("emulate", { network: "offline" }),
      ...reset,
      args: (t) => ({ url: t.url("/second?gone"), ...(waitUntil === "none" && { waitUntil }) }),
      check: (r, _, t) => {
        match(String(r.error), /^navigate: the tab is offline/);
        equal(t.requests("/second").length, 0);
      },
    });
  }
  emulation("close_tab", "a tab that is offline and has lost a page closes", {
    browsers: ["firefox"],
    alone: true,
    setup: async (t) => {
      await t.must("emulate", { network: "offline" });
      ok((await t.call("navigate", { url: t.url("/second?gone") })).error);
    },
    args: async (t) => ({ tabId: (await t.must("list_tabs", { all: true })).json.tabs.find((x) => x.url.includes(t.key)).id }),
    check: async (r, page) => {
      equal(r.json.success, true);
      equal(await page.exists(), false);
    },
  });
  // macOS gives a test browser no location. Elsewhere DevTools overrides that, which it cannot for
  // the private windows of Chrome; its setting for the site says "allow" and changes nothing.
  const noPlace = { incognito: { notThere: (browser) => browser === "chrome" && "not tested: the test cannot give a page in Chrome's incognito window the permission to ask for the location" } };
  emulation("set_geolocation", "with a long latency the page's first script still does not get the real place", {
    ...noPlace,
    setup: async (t) => {
      await toFront(t);
      await t.must("emulate", { userAgent: "FixtureAgent/1.0", network: { latencyMs: 1600 } });
    },
    cleanup: async (t) => {
      await t.call("emulate", { reset: true });
      await t.call("set_geolocation", { clear: true });
    },
    args: { latitude: 12.5, longitude: 77.5 },
    check: async (_, __, t) => {
      await t.must("navigate", { url: t.url("/device?slow") });
      const next = t.page("/device?slow");
      equal(await next.eval("firstAgent"), "FixtureAgent/1.0");
      deepEqual(await next.eval("firstPlace"), [12.5, 77.5]);
    },
  });
  emulation("emulate", "network: latency", {
    ...reset,
    args: { network: { latencyMs: 500 } },
    check: async (_, page) => {
      const ms = await page.eval(`(async () => { const at = performance.now(); await (await fetch("/api/item")).text(); return performance.now() - at; })()`);
      ok(ms >= 450, `took ${Math.round(ms)} ms`);
    },
  });
  emulation("emulate", "network: upload speed", {
    ...reset,
    args: { network: { uploadKbps: 400 } },
    check: async (_, page) => {
      const ms = await page.eval(`(async () => { const at = performance.now(); await (await fetch("/api/save", { method: "POST", body: "x".repeat(50000) })).text(); return performance.now() - at; })()`);
      ok(ms >= 600, `50 kB at 400 kbit/s took ${Math.round(ms)} ms`);
    },
    firefox: notInFirefox("emulate", "network.uploadKbps"),
  });
  // The machine's own setting may already be the emulated one: ask for the other.
  const opposite = (option, on, off, query) => ({
    args: async (t, page) => {
      t.session.state.was = await page.eval(media(query));
      return { [option]: t.session.state.was ? off : on };
    },
    check: async (_, page, t) => equal(await page.eval(media(query)), !t.session.state.was),
  });
  emulation("emulate", "colorScheme", { ...reset, ...opposite("colorScheme", "dark", "light", "(prefers-color-scheme: dark)"), firefox: notInFirefox("emulate", "colorScheme") });
  for (const [option, args, expression, expected] of [
    ["locale", { locale: "de-DE" }, "(1234.5).toLocaleString()", "1.234,5"],
    ["timezone", { timezone: "Asia/Tokyo" }, "Intl.DateTimeFormat().resolvedOptions().timeZone", "Asia/Tokyo"],
    ["touch", { touch: { maxTouchPoints: 3 } }, "navigator.maxTouchPoints", 3],
  ]) {
    emulation("emulate", option, {
      ...reset,
      setup: async (_, page) => notEqual(await page.eval(expression), expected),
      args,
      check: async (_, page) => equal(await page.eval(expression), expected),
      firefox: notInFirefox("emulate", option),
    });
  }
  emulation("emulate", "cpuThrottle", {
    ...reset,
    setup: async (t, page) => void (t.session.state.fast = await page.eval(SPIN)),
    args: { cpuThrottle: 6 },
    check: async (_, page, t) => {
      const slow = await page.eval(SPIN);
      ok(slow > t.session.state.fast * 2, `${t.session.state.fast} ms before, ${slow} ms after`);
    },
    firefox: notInFirefox("emulate", "cpuThrottle"),
  });
  emulation("emulate", "reset: a tab that is not shown has its real size back at once", {
    browsers: ["chrome"], // Firefox has its own case with the emulation it builds
    setup: async (t, page) => {
      t.session.state.size = await page.eval("[document.visibilityState, innerWidth, innerHeight]");
      await t.must("set_viewport", { width: 420, height: 640 });
      deepEqual(await page.eval("[innerWidth, innerHeight]"), [420, 640]);
    },
    args: { reset: true },
    check: async (_, page, t) => {
      equal(t.session.state.size[0], "hidden");
      deepEqual(await page.eval("[document.visibilityState, innerWidth, innerHeight]"), t.session.state.size);
    },
  });
  emulation("emulate", "reset undoes it", {
    setup: async (t, page) => {
      await t.must("emulate", { viewport: { width: 400, height: 700 } });
      await becomes(page, [400, 700]);
    },
    args: { reset: true },
    check: (_, page) => eventually(() => size(page), ([width]) => width !== 400, "still 400 px wide"),
  });

  for (const [option, on, off, query] of [
    ["media", "print", "screen", "print"],
    ["colorScheme", "dark", "light", "(prefers-color-scheme: dark)"],
    ["reducedMotion", "reduce", "no-preference", "(prefers-reduced-motion: reduce)"],
    ["contrast", "more", "no-preference", "(prefers-contrast: more)"],
    ["forcedColors", "active", "none", "(forced-colors: active)"],
  ]) {
    emulation("emulate_media", option, {
      cleanup: (t) => t.call("emulate_media", { media: "" }),
      ...opposite(option, on, off, query),
      firefox: notInFirefox("emulate_media"),
    });
  }

  // Chrome answers a page's location request only once its tab has been shown.
  const nowhere = { ...noPlace, setup: toFront, cleanup: (t) => t.call("set_geolocation", { clear: true }) };
  emulation("set_geolocation", "the page reads the given place", { ...nowhere, args: { latitude: 12.5, longitude: 77.5 }, check: async (_, page) => deepEqual(await page.eval("where()"), [12.5, 77.5]) });
  emulation("set_geolocation", "survives a navigation", {
    ...nowhere,
    args: { latitude: 12.5, longitude: 77.5 },
    check: async (_, __, t) => {
      await t.must("navigate", { url: t.url("/device?again") });
      deepEqual(await t.page("/device?again").eval("where()"), [12.5, 77.5]);
    },
  });
  emulation("set_geolocation", "clear ends it", {
    ...noPlace,
    setup: async (t, page) => {
      await toFront(t);
      await t.must("set_geolocation", { latitude: 12.5, longitude: 77.5 });
      deepEqual(await page.eval("where()"), [12.5, 77.5]);
    },
    args: { clear: true },
    check: async (_, page) => notEqual(String(await page.eval("where()")), "12.5,77.5"),
  });

  // The page's process does nothing else for `ms`, from a moment after this returns.
  const busy = (page, ms) => page.eval(`(() => { const c = new MessageChannel(); c.port1.onmessage = () => { const end = Date.now() + ${ms}; while (Date.now() < end); }; c.port2.postMessage(0); return true; })()`);
  const somewhere = { latitude: 12.5, longitude: 77.5 };
  emulation("set_geolocation", "a busy page: the next page's first script still does not get the real place", {
    browsers: ["firefox"],
    setup: toFront,
    cleanup: (t) => t.call("set_geolocation", { clear: true }),
    args: somewhere,
    check: async (_, page, t) => {
      await busy(page, 4500);
      const r = await t.must("navigate", { url: t.url("/device?slow") });
      deepEqual(await t.page("/device?slow").eval("firstPlace"), [12.5, 77.5]);
      equal(/may have read/.test(r.text), false);
    },
  });
  emulation("set_geolocation", "a page from the site's service worker: it has the place, and the reply says that it may have read the real one", {
    browsers: ["firefox"],
    page: "/worker-page",
    setup: async (t, page) => {
      await toFront(t);
      await eventually(() => page.eval("window.isReady === true"), Boolean, "no service worker");
    },
    cleanup: async (t) => {
      await t.page(t.key).eval("navigator.serviceWorker.getRegistrations().then((all) => Promise.all(all.map((r) => r.unregister()))).then(() => true)").catch(() => {});
      await t.call("set_geolocation", { clear: true });
    },
    args: somewhere,
    check: async (r, page, t) => {
      match(r.json.note, /service worker/);
      const asked = t.requests("/worker-page").length;
      const { text } = await t.must("navigate", { url: t.url("/worker-page?again") });
      await titled(page, "From the worker");
      equal(t.requests("/worker-page").length, asked);
      // With the page, or with the next reply: here the one that has nothing but a picture and text.
      const shot = await t.must("take_screenshot", {});
      match(`${text} ${shot.text}`, /may have read the real location/);
      deepEqual(await page.eval("where()"), [12.5, 77.5]);
      equal(/may have read/.test((await t.must("take_snapshot", {})).text), false);
    },
  });
  // What ends the wait for a page that is held: [what is done, whether the tab is still there].
  const pid = (t) => t.session.driver.privileged(`for (const win of Services.wm.getEnumerator("navigator:browser")) for (const { linkedBrowser } of win.gBrowser.tabs)
    if (linkedBrowser.currentURI.spec.includes(${JSON.stringify(t.key)})) return linkedBrowser.browsingContext.currentWindowGlobal.osPid;`);
  for (const [how, end] of [
    ["the tab goes somewhere else", async (t) => void (await t.call("navigate", { url: t.url("/device?slow&else"), waitUntil: "none" }))],
    ["reload", async (t) => void (await t.call("navigate", { action: "reload", waitUntil: "none" }))],
    ["its process crashes", async (t) => process.kill(t.session.state.pid, "SIGKILL")],
    ["its tab is discarded", (t) => t.extension(`chrome.tabs.query({}).then((all) => chrome.tabs.discard(all.find((x) => x.url?.includes(${JSON.stringify(t.key)})).id)).then(() => true)`)],
    ["the add-on is turned off", (t) => t.session.driver.disable()],
  ]) {
    emulation("set_geolocation", `a page is not held for ever: ${how}`, {
      browsers: ["firefox"],
      alone: true,
      args: somewhere,
      check: async (_, page, t) => {
        deepEqual(await page.eval("where()"), [12.5, 77.5]);
        t.session.state.pid = await pid(t);
        await busy(page, 3000);
        await t.call("navigate", { url: t.url("/device?slow&held"), waitUntil: "none" });
        await end(t);
        if (how.includes("crashes")) {
          await sleep(1000);
          await t.must("navigate", { url: t.url("/device?slow&after") });
          notEqual(await pid(t), t.session.state.pid);
        }
        if (how.includes("discarded")) await t.must("navigate", { url: t.url("/device?slow&after") });
        // "reload" may bring back the page before.
        await eventually(() => page.eval("document.readyState + location.search").catch(() => ""), (now) => (how === "reload" ? /^complete/ : /^complete.*slow/).test(now), "no page came", 12000);
        if (!how.includes("add-on")) await eventually(() => page.eval("where()").catch(String), (now) => String(now) === "12.5,77.5", "not the emulated place", 10000);
      },
    });
  }
  emulation("wait_for_new_tab", "a page with a size of its own opens a tab: the user sees nothing of it, and it is AutoDOM's", {
    browsers: ["firefox"],
    alone: true,
    page: "/popups",
    setup: async (t) => {
      await t.must("set_viewport", { width: 420, height: 640 });
      t.session.state.before = await t.extension(`chrome.tabs.query({ active: true }).then((all) => all.filter((x) => !x.url.includes(${JSON.stringify(t.key)})).map((x) => x.id))`);
    },
    run: async (t, page) => {
      const waits = t.call("wait_for_new_tab", { timeout: 6000 });
      await sleep(300);
      await page.userClick("tab"); // allowed as a user's click, in a window nobody is in
      return waits;
    },
    check: async (r, _, t) => {
      const { id: tabId } = r.json.newTab;
      const at = (id) => t.extension(`chrome.tabs.get(${id}).then((x) => ({ active: x.active, groupId: x.groupId, windowId: x.windowId }))`);
      const { before } = t.session.state;
      equal(before.length, 1);
      equal((await at(before[0])).active, true, "the user's tab is in front again");
      notEqual((await at(tabId)).groupId, -1);
      await t.must("set_viewport", { width: 500, height: 600 });
      deepEqual(await t.page(`/second?opened&${t.key}`).eval("[innerWidth, innerHeight]"), [500, 600]);
      const { json } = await t.must("finish_session", {});
      equal(json.leftOpen, undefined);
      equal(json.closed.length, 2);
      deepEqual(await t.extension("chrome.windows.getAll({ populate: true }).then((all) => all.map((w) => w.type))"), ["normal"]);
    },
  });
  emulation("open_new_tab", "goes to the user's window, not into the one that gives a tab its size", {
    browsers: ["firefox"],
    alone: true,
    setup: async (t) => {
      await t.must("set_viewport", { width: 420, height: 640 });
      // As when another application is in front: the popup is the window used last.
      const tab = `(await chrome.tabs.query({})).find((x) => x.url?.includes(${JSON.stringify(t.key)}))`;
      t.session.state.first = await t.extension(`(async () => { const tab = ${tab}; await chrome.windows.update(tab.windowId, { focused: true }); return { id: tab.id, windowId: tab.windowId }; })()`);
    },
    args: (t) => ({ url: t.url("/second?new") }),
    check: async (r, _, t) => {
      const { first } = t.session.state;
      notEqual(await t.extension(`chrome.tabs.get(${r.json.tabId}).then((tab) => tab.windowId)`), first.windowId);
      await t.must("pin_tab", { tabId: first.id });
      await t.must("emulate", { reset: true });
      const at = await t.extension(`chrome.windows.getAll({ populate: true }).then((all) => all.map((w) => [w.type, w.tabs.some((x) => x.id === ${first.id})]))`);
      deepEqual(at, [["normal", true]]);
    },
  });
  // Where a tab of the user's is, and what its page says.
  const ofUser = async (t, page) => ({
    ...(await t.extension(`(async () => {
      const [tab] = (await chrome.tabs.query({})).filter((x) => x.url?.includes(${JSON.stringify(t.key)}));
      return { windowId: tab.windowId, index: tab.index, active: tab.active, groupId: tab.groupId, windows: (await chrome.windows.getAll()).length };
    })()`)),
    page: await page.eval("[navigator.userAgent, navigator.onLine, innerWidth, innerHeight].join()"),
  });
  emulation("close_popup", "the window that gives a tab its size is not a popup of the page", {
    ...reset,
    browsers: ["firefox"],
    setup: async (t) => {
      const waits = t.call("wait_for_popup", { timeout: 2500 });
      await t.must("set_viewport", { width: 420, height: 640 });
      match(String((await waits).error), /No new popup/);
      equal((await t.must("list_popups", {})).json.popupCount, 0);
    },
    args: async (t) => ({ windowId: await t.extension(`chrome.tabs.query({}).then((all) => all.find((x) => x.url?.includes(${JSON.stringify(t.key)})).windowId)`) }),
    expectsError: true,
    check: async (r, page) => {
      match(String(r.error), /is no popup of the page.*emulate \{reset:true\}/);
      deepEqual(await size(page), [420, 640]);
    },
  });
  emulation("finish_session", "a tab of the user's gets everything back: its place, size, user agent and network", {
    browsers: ["firefox"],
    alone: true,
    page: undefined,
    setup: async (t, page) => {
      const tabId = await t.extension(`chrome.tabs.create({ url: ${JSON.stringify(t.url("/device"))}, active: true }).then((tab) => tab.id)`);
      await eventually(() => page.eval("document.readyState").catch(() => ""), (now) => now === "complete", "the page did not load");
      t.session.state.before = await ofUser(t, page);
      equal(t.session.state.before.active, true);
      await t.must("pin_tab", { tabId });
      await t.must("set_geolocation", { latitude: 12.5, longitude: 77.5 });
      await t.must("emulate", { userAgent: "FixtureAgent/1.0", network: "offline", viewport: { width: 420, height: 640 } });
      equal(await page.eval("[navigator.userAgent, navigator.onLine, innerWidth, innerHeight].join()"), "FixtureAgent/1.0,false,420,640");
    },
    args: {},
    check: async (r, page, t) => {
      equal(r.json.restored.length, 1);
      deepEqual(await ofUser(t, page), t.session.state.before);
      equal(await page.eval(`fetch("/api/item").then(() => "online", () => "offline")`), "online");
      notEqual(String(await page.eval("where()")), "12.5,77.5");
    },
  });
  emulation("finish_session", "a tab that asks before it is left stays, without the emulation", {
    browsers: ["firefox"],
    alone: true,
    page: "/ask-to-leave",
    setup: async (t, page) => {
      await t.must("emulate", { userAgent: "FixtureAgent/1.0", viewport: { width: 420, height: 640 } });
      await page.userPress("touch");
      await t.session.driver.privileged("");
    },
    args: {},
    expectsError: true,
    check: async (r, page, t) => {
      match(String(r.error), /^The session has ended\. Tab \d+ is still open and was left to the user: its page asks before it is left/);
      await eventually(() => t.session.driver.nativeDialogs(t.key), (open) => open.length === 1, "the question did not open");
      await t.session.driver.nativeDialogs(t.key, "dismiss");
      await eventually(() => page.eval("navigator.userAgent").catch(() => ""), (now) => /^Mozilla/.test(now), "it is still emulated");
      const { windows } = await ofUser(t, page);
      equal(windows, 1);
    },
  });

  // The user's tab is in the container "Personal"; AutoDOM is asked to work in it.
  emulation("get_cookies", "a tab in a Firefox container: set_cookie, get_cookies and delete_cookie use its cookies", {
    browsers: ["firefox"],
    page: undefined,
    incognito: { notThere: "Firefox has no containers in private windows" },
    run: async (t) => {
      const url = t.url("/device?container");
      await t.session.driver.privileged(`Services.wm.getMostRecentWindow("navigator:browser").gBrowser.addTab(${JSON.stringify(url)}, {
        userContextId: 1, inBackground: true, triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() }); return true;`);
      const page = t.page("/device?container");
      await eventually(() => page.eval("document.readyState").catch(() => ""), (now) => now === "complete", "the container tab did not load");
      const { json } = await t.must("list_tabs", { all: true });
      const { id: tabId } = json.tabs.find((x) => x.url.includes(t.key));
      t.undo(() => t.call("close_tab", { tabId, force: true }));
      await t.must("pin_tab", { tabId });
      await t.must("set_cookie", { name: "inside", value: "1" });
      equal(await page.eval("document.cookie"), "inside=1");
      const read = await t.call("get_cookies", {});
      const elsewhere = await t.extension(`chrome.cookies.getAll({ url: ${JSON.stringify(url)}, name: "inside" }).then((all) => all.length)`);
      await t.must("delete_cookie", { name: "inside" });
      return { ...read, elsewhere, after: await page.eval("document.cookie") };
    },
    check: (r) => {
      deepEqual(r.json.cookies.map((c) => c.name), ["inside"]); // its value is hidden; the page has shown it
      deepEqual([r.elsewhere, r.after], [0, ""]);
    },
  });
}

// ─── capture ─────────────────────────────────────────────────
{
  const capture = inGroup("capture", { page: "/basic" });
  const image = (r) => {
    equal(r.images.length, 1, r.text.slice(0, 200));
    return imageSize(r.images[0]);
  };
  capture("take_screenshot", "viewport", {
    check: async (r, page) => {
      const { width, height } = image(r);
      const [w, h] = await page.eval("[innerWidth, innerHeight]");
      ok(Math.abs(width / height - w / h) < 0.03, `${width}×${height} for a ${w}×${h} viewport`);
    },
  });
  capture("take_screenshot", "full page", {
    args: { fullPage: true },
    check: async (r, page) => {
      const { width, height } = image(r);
      const [w, h] = await page.eval("[document.documentElement.clientWidth, document.documentElement.scrollHeight]");
      ok(Math.abs(height / width - h / w) < 0.1, `${width}×${height} for a ${w}×${h} page`);
    },
  });
  capture("take_screenshot", "one element", {
    page: "/media",
    args: { selector: "#picture" },
    check: (r) => {
      const { width, height } = image(r);
      ok(width >= 40 && width <= 160 && height >= 30 && height <= 140, `${width}×${height} for a 40×30 image`);
    },
  });
  for (const format of ["png", "jpeg", "webp"]) capture("take_screenshot", format, { args: { format }, check: (r) => equal(image(r).type, format) });
  capture("take_screenshot", "leaves the user's tab in front", {
    check: async (r, page, t) => {
      image(r);
      const { json } = await t.must("list_tabs", { all: true });
      equal(json.tabs.find((x) => x.url.includes(t.key)).active, false);
    },
  });
  capture("take_screenshot", "never shows the tab, not even for a moment", {
    setup: (_, page) => page.eval(`void (window.shown = [document.visibilityState], document.addEventListener("visibilitychange", () => shown.push(document.visibilityState)))`),
    run: async (t) => {
      for (const args of [{ fullPage: true }, { selector: "#go" }, { format: "webp" }]) image(await t.must("take_screenshot", args));
      return t.call("take_screenshot", {});
    },
    check: async (r, page) => {
      image(r);
      deepEqual(await page.eval("shown"), ["hidden"]);
    },
  });
  // The colour at a point of a picture, given as fractions of its width and height.
  const colourAt = (page, r, x, y) =>
    page.eval(`fetch("data:image/png;base64,${r.images[0].data}").then((f) => f.blob()).then(createImageBitmap).then((b) => {
      const pen = Object.assign(document.createElement("canvas"), { width: b.width, height: b.height }).getContext("2d");
      pen.drawImage(b, 0, 0);
      return [...pen.getImageData(Math.floor(b.width * ${x}), Math.floor(b.height * ${y}), 1, 1).data].slice(0, 3);
    })`);
  // Without a pause: the picture shows a hidden tab as it is, not as it was before the change.
  const change = (js) => (_, page) => page.eval(`void (${js})`);
  const stripe = (top, colour) => `document.body.insertAdjacentHTML("beforeend", '<div style="position:absolute;left:0;width:100%;height:100px;top:${top}px;background:${colour}"></div>')`;
  capture("take_screenshot", "full page: drawn down to its end", {
    setup: change(stripe(4900, "rgb(200,0,100)")),
    args: { fullPage: true, format: "png" },
    check: async (r, page) => {
      image(r);
      equal(await page.eval("document.documentElement.scrollHeight"), 5000);
      deepEqual(await colourAt(page, r, 0.5, 0.99), [200, 0, 100]);
    },
  });
  capture("take_screenshot", "full page: says so when the picture stops before the end", {
    setup: change(stripe(14900, "rgb(200,0,100)")),
    args: { fullPage: true },
    check: (r) => {
      image(r);
      match(r.text, /15000px tall; the image stops at 12000px/);
    },
  });
  capture("take_screenshot", "a scrolled page: the part in view", {
    setup: change(`${stripe(2000, "rgb(0,120,240)")}, scrollTo(0, 2000)`),
    args: { format: "png" },
    check: async (r, page) => {
      image(r);
      deepEqual(await colourAt(page, r, 0.5, 0.02), [0, 120, 240]);
      equal(await page.eval("scrollY"), 2000);
    },
  });
  capture("take_screenshot", "annotate: refs match the page", {
    args: { annotate: true },
    check: async (r, page, t) => {
      image(r);
      const ref = /(@e\d+)[^@\n]*\bGo\b/.exec(r.text)?.[1];
      ok(ref, `no ref for the Go button in: ${r.text.slice(0, 200)}`);
      await t.must("click", { ref });
      await sawEvent(page, "click:go");
    },
  });
  const isPdf = (bytes) => {
    const pdf = bytes.toString("latin1");
    match(pdf, /^%PDF-/);
    match(pdf, /%%EOF\s*$/);
  };
  capture("print_to_pdf", "returns a PDF", {
    // As a client would: from the file the reply names, or from the reply.
    check: (r) => {
      if (!r.json?.path) return isPdf(Buffer.from(/"data":"([A-Za-z0-9+/=]+)"/.exec(r.text)?.[1] || "", "base64"));
      const pdf = readFileSync(r.json.path);
      equal(pdf.length, r.json.bytes);
      isPdf(pdf);
    },
    incognito: { refused: /^INCOGNITO_NOT_SAVED: .*Call again with filePath\.$/ },
    firefox: notInFirefox("print_to_pdf"),
  });
  capture("print_to_pdf", "one that fits comes in the reply", {
    setup: (_, page) => page.eval(`void document.body.replaceChildren()`),
    check: (r) => {
      equal(r.json.path, undefined, r.text.slice(0, 200));
      isPdf(Buffer.from(r.json.data, "base64"));
    },
    firefox: notInFirefox("print_to_pdf"),
  });
  capture("print_to_pdf", "writes the file it is told to", {
    args: (t) => ({ filePath: join(t.dir, "page.pdf") }),
    check: async (r, _, t) => {
      equal(r.json.path, join(t.dir, "page.pdf"));
      isPdf(readFileSync(r.json.path));
      match(String((await t.call("print_to_pdf", { filePath: r.json.path })).error), /exists/);
    },
    firefox: notInFirefox("print_to_pdf"),
  });
  capture("performance_start_trace", "starts", {
    check: async (_, __, t) => {
      const file = join(t.home, "tmp", "started.json");
      await t.must("performance_stop_trace", { filePath: file, overwrite: true });
      ok(JSON.parse(readFileSync(file, "utf8")).traceEvents.length > 0);
    },
    cleanup: (t) => t.call("performance_stop_trace", { filePath: join(t.home, "tmp", "ignored.json"), overwrite: true }),
    firefox: notInFirefox("performance_start_trace"),
  });
  capture("performance_stop_trace", "writes a trace DevTools can open", {
    setup: async (t) => {
      const started = await t.call("performance_start_trace", { reload: true });
      if (t.browser === "chrome") equal(started.error, undefined);
      await sleep(500);
    },
    args: (t) => ({ filePath: join(t.home, "tmp", "trace.json"), overwrite: true }),
    check: (_, __, t) => ok(JSON.parse(readFileSync(join(t.home, "tmp", "trace.json"), "utf8")).traceEvents.length > 0),
    firefox: notInFirefox("performance_stop_trace"),
  });
  capture("step_trail", "keeps a picture of the last action", {
    setup: (t) => t.must("click", { selector: "#go" }),
    args: { action: "get", last: 1 },
    check: (r) => image(r),
    incognito: { check: (r) => match(r.text, /^No step frames for this session/) },
  });
}

// ─── storage ─────────────────────────────────────────────────
{
  const storage = inGroup("storage", { page: "/basic" });
  const cookie = (page) => page.eval("document.cookie");
  const setCookie = (value) => (_, page) => page.eval(`void (document.cookie = "${value}; path=/")`);
  const seenCookie = (r) => (r.json.result?.cookies || r.json.cookies || r.json).find((c) => c.name === "seen")?.value;
  storage("get_cookies", "names the page's cookie and hides its value", {
    setup: setCookie("seen=visible-value"),
    check: (r) => {
      equal(seenCookie(r), "[hidden, 13 characters]");
      ok(!r.text.includes("visible-value"));
    },
  });
  storage("get_cookies", "gives the value once the user approves it", {
    setup: setCookie("seen=visible-value"),
    run: async (t) => {
      const { json, text } = await t.call("get_cookies", { values: true });
      ok(json?.confirmId, `it did not ask: ${text.slice(0, 200)}`);
      ok(!text.includes("visible-value"));
      await answerInPanel(t, json.confirmId);
      return t.call("confirm_action", { confirmId: json.confirmId });
    },
    check: (r) => equal(seenCookie(r), "visible-value"),
  });
  storage("set_cookie", "the page sees it", { args: { name: "given", value: "v1" }, check: async (_, page) => match(await cookie(page), /given=v1/) });
  storage("delete_cookie", "only the named one goes", {
    setup: (t, page) => setCookie("keep=1")(t, page).then(() => setCookie("drop=1")(t, page)),
    args: { name: "drop" },
    check: async (_, page) => {
      match(await cookie(page), /keep=1/);
      ok(!(await cookie(page)).includes("drop="));
    },
  });
  storage("clear_cookies", "none are left", { setup: setCookie("any=1"), check: async (_, page) => equal(await cookie(page), "") });

  storage("set_storage", "clear needs nothing else", {
    setup: (_, page) => page.eval(`(localStorage.setItem("k", "v"), localStorage.length)`),
    args: { clear: true },
    check: async (_, page) => equal(await page.eval("localStorage.length"), 0),
  });
  storage("set_storage", "local and session", {
    args: { type: "local", key: "k", value: "v" },
    check: async (_, page, t) => {
      equal(await page.eval(`localStorage.getItem("k")`), "v");
      await t.must("set_storage", { type: "session", key: "s", value: "w" });
      equal(await page.eval(`sessionStorage.getItem("s")`), "w");
      await t.must("set_storage", { type: "local", key: "k", value: null });
      equal(await page.eval(`localStorage.getItem("k")`), null);
    },
  });
  storage("get_storage", "local", {
    setup: (_, page) => page.eval(`void localStorage.setItem("read", "teal-77")`),
    args: { type: "local", key: "read" },
    check: (r) => match(r.text, /teal-77/),
  });
  storage("get_storage", "indexeddb records", {
    setup: (_, page) =>
      page.eval(`new Promise((done, fail) => { const open = indexedDB.open("shop", 1); open.onerror = fail;
        open.onupgradeneeded = () => open.result.createObjectStore("items");
        open.onsuccess = () => { const tx = open.result.transaction("items", "readwrite"); tx.objectStore("items").put({ colour: "teal" }, "pen"); tx.oncomplete = () => { open.result.close(); done(true); }; }; })`),
    args: { type: "indexeddb", database: "shop", store: "items" },
    check: (r) => match(r.text, /teal/),
  });
  storage("site_notes", "keeps a note for the site", {
    args: { action: "write", text: "the Go button is slow" },
    check: async (_, __, t) => match((await t.must("site_notes", { action: "read" })).text, /the Go button is slow/),
    incognito: { args: (t) => ({ action: "write", text: "the Go button is slow", origin: t.url("/") }), refused: /^INCOGNITO_NOT_SAVED: .*Notes about a site/ },
  });
}

// ─── media ───────────────────────────────────────────────────
{
  const media = inGroup("media", { page: "/media" });
  // Chrome loads a video only once its tab has been shown.
  const loaded = {
    setup: async (t, page) => {
      await toFront(t);
      await eventually(() => page.eval("video.readyState"), (s) => s >= 2, "the video did not load");
    },
  };
  const video = (page, property) => page.eval(`video.${property}`);
  const pictures = (r, least = 1) => {
    ok(r.images.length >= least, `${r.images.length} images; ${r.text.slice(0, 200)}`);
    return r.images.map(imageSize);
  };
  media("media_list", "finds the video", { ...loaded, check: (r) => match(r.text, /clip\.webm/) });
  media("media_control", "seeks", { ...loaded, args: { action: "seekTo", value: 2 }, check: async (_, page) => ok(Math.abs((await video(page, "currentTime")) - 2) < 0.3) });
  media("media_control", "plays and pauses", {
    ...loaded,
    args: { action: "play" },
    check: async (_, page, t) => {
      equal(await video(page, "paused"), false);
      await t.must("media_control", { action: "pause" });
      equal(await video(page, "paused"), true);
    },
  });
  media("media_control", "sets speed and volume", {
    ...loaded,
    args: { action: "playbackRate", value: 1.5 },
    check: async (_, page, t) => {
      equal(await video(page, "playbackRate"), 1.5);
      await t.must("media_control", { action: "volume", value: 0.5 });
      equal(await video(page, "volume"), 0.5);
    },
  });
  media("media_get_captions", "reads both cues", {
    ...loaded,
    check: (r) => {
      match(r.text, /First caption/);
      match(r.text, /Second caption/);
    },
  });
  media("media_capture_frame", "at a time, and puts the time back", {
    ...loaded,
    args: { atSec: 3 },
    check: async (r, page, t) => {
      pictures(r);
      ok((await video(page, "currentTime")) < 0.5);
      const now = await t.must("media_capture_frame", {});
      ok(r.images[0].data !== now.images[0].data, "the frame at 3 s is the one at 0 s");
    },
  });
  media("media_sample_frames", "several frames", { ...loaded, args: { count: 3 }, check: (r) => pictures(r, 2) });
  media("media_verify_playback", "sees a playing video advance", {
    setup: async (t, page) => {
      await loaded.setup(t, page);
      await page.eval("video.play()");
    },
    args: { durationSec: 1 },
    check: (r) => ok(r.json.counters.observed > 0, r.text.slice(0, 200)),
  });
  media("media_read_chunk", "reads that evidence", {
    setup: async (t, page) => {
      await loaded.setup(t, page);
      await page.eval("video.play()");
    },
    args: async (t) => ({ verificationId: (await t.must("media_verify_playback", { durationSec: 1, mode: "detailed" })).json.verificationId, chunkIndex: 0 }),
    check: (r) => ok(r.json.frames.length > 0, r.text.slice(0, 200)),
  });
  media("image_list", "finds the picture", {
    check: (r) => {
      match(r.text, /Red and blue/);
      match(r.text, /\b40\b/);
    },
  });
  media("image_get_data", "returns it", { args: { selector: "#picture", format: "png" }, check: (r) => deepEqual(pictures(r)[0], { type: "png", width: 40, height: 30 }) });

  // Only the chat panel can call these.
  const chat = (tool, name, { call, ...test }) =>
    media(tool, name, {
      page: "/basic",
      ...test,
      run: async (t, page) => {
        const reply = await call(t, page);
        return { json: reply, text: JSON.stringify(reply) ?? "", images: [], error: reply?.error };
      },
    });
  chat("canvas_interact", "clicks a point of the canvas", {
    call: (t) => fromPanel(t, "canvas_interact", { action: "click", selector: "#canvas", x: 10, y: 20 }),
    check: async (_, page) => {
      const [x, y] = (await page.eval("window.canvasClick ?? null")) || [];
      ok(Math.abs(x - 10) <= 1 && Math.abs(y - 20) <= 1, `the canvas was clicked at ${x}, ${y}`);
    },
  });
  chat("canvas_interact", "every action works without its optional arguments", {
    call: async (t) => {
      const replies = {};
      for (const action of ["get_size", "get_image_data", "read_pixel", "draw_path"]) replies[action] = await fromPanel(t, "canvas_interact", { action });
      return replies;
    },
    check: ({ json: r }) => {
      deepEqual([r.get_size.width, r.get_size.height], [100, 50]);
      match(r.get_image_data.dataUrl, /^data:image\/png/);
      match(r.read_pixel.error, /x and y required/);
      match(r.draw_path.error, /pathCommands/);
    },
  });
  chat("macro_record_start", "starts watching the page", {
    call: (t) => fromPanel(t, "macro_record_start"),
    check: async (_, page, t) => {
      await page.eval(`document.getElementById("go").click()`);
      const { events: seen } = await fromPanel(t, "macro_record_stop");
      ok(seen?.some((e) => e.type === "click"), `it saw ${JSON.stringify(seen)}`);
    },
  });
  chat("macro_record_stop", "returns what the user did", {
    call: async (t, page) => {
      await fromPanel(t, "macro_record_start");
      await page.eval(`document.getElementById("go").click()`);
      return fromPanel(t, "macro_record_stop");
    },
    check: (r) => deepEqual(r.json.events.map((e) => e.type), ["click"]),
  });
  chat("macro_replay", "repeats it", {
    call: async (t, page) => {
      await fromPanel(t, "macro_record_start");
      await page.eval(`document.getElementById("go").click()`);
      const { events: recorded } = await fromPanel(t, "macro_record_stop");
      await page.eval("void (events.length = 0)");
      return fromPanel(t, "macro_replay", { events: recorded, speed: 10 });
    },
    check: (_, page) => sawEvent(page, "click:go"),
  });
  chat("tab_recording_status", "says nothing is recorded", {
    call: (t) => fromPanel(t, "tab_recording_status"),
    check: (r) => equal(r.json.recording, false),
  });
  // Recording needs a permission that only a user's click can grant: the
  // documented answer without it is this error.
  chat("tab_recording_start", "without the permission: says how to grant it", {
    browsers: ["chrome"],
    expectsError: true,
    call: (t) => fromPanel(t, "tab_recording_start"),
    check: (r) => equal(r.json.permissionRequired, "tabCapture"),
  });
  // Firefox needs no permission. The page turns red, then blue: the video has to show both.
  const paint = (page, color) => page.eval(`void (document.body.replaceChildren(), document.documentElement.style.background = document.body.style.background = "${color}")`);
  const record = {
    browsers: ["firefox"],
    timeout: 40000,
    setup: (_, page) => paint(page, "rgb(255, 0, 0)"),
    cleanup: (t) => t.driver.panel({ type: "CHAT_TOOL_CALL", tool: "tab_recording_stop", params: {}, requestId: "e2e" }),
  };
  const toolbarIcon = (t) => t.extension("Promise.all([chrome.action.getBadgeText({}), chrome.action.getTitle({})])");
  const stopped = async (t) => {
    const reply = await t.driver.panel({ type: "CHAT_TOOL_CALL", tool: "tab_recording_stop", params: {}, requestId: "e2e" });
    equal(reply.ok, true, JSON.stringify(reply));
    ok(reply.sizeBytes > 0 && reply.durationMs > 0, JSON.stringify(reply));
    match(reply.mimeType, /^video\/webm/);
    return reply;
  };
  // Saved as the panel saves it, then played in the page.
  async function played(t, page, { objectUrl, sizeBytes }) {
    const filename = `recording-${t.key.replace("=", "")}.webm`;
    const saved = await t.driver.panel({ type: "DOWNLOAD_LAST_RECORDING", objectUrl, filename });
    equal(saved.ok, true, JSON.stringify(saved));
    const file = join(t.driver.downloads, filename);
    await eventually(() => existsSync(file) && readFileSync(file).length, (size) => size === sizeBytes, "the video was not saved whole", 8000);
    return page.eval(`(async () => {
      const video = document.createElement("video");
      video.muted = true;
      const on = (name) => new Promise((r, no) => (video.addEventListener(name, r, { once: true }), video.addEventListener("error", () => no(new Error("the video does not play: " + video.error?.message)), { once: true })));
      const ready = on("loadeddata");
      video.src = URL.createObjectURL(new Blob([Uint8Array.fromBase64("${readFileSync(file).toString("base64")}")], { type: "video/webm" }));
      await ready;
      const canvas = Object.assign(document.createElement("canvas"), { width: 8, height: 8 });
      const context = canvas.getContext("2d", { willReadFrequently: true });
      const colors = [];
      const look = () => {
        context.drawImage(video, 0, 0, 8, 8);
        const [r, g, b] = context.getImageData(4, 4, 1, 1).data;
        const color = r > 180 && b < 80 ? "red" : b > 180 && r < 80 ? "blue" : [r, g, b].join();
        if (colors.at(-1) !== color) colors.push(color);
      };
      look();
      const ended = on("ended");
      const timer = setInterval(look, 30);
      await video.play();
      await ended;
      look();
      clearInterval(timer);
      return { colors, width: video.videoWidth, height: video.videoHeight, seconds: video.currentTime, sound: video.mozHasAudio };
    })()`, { timeout: 8000 });
  }
  chat("tab_recording_start", "records video", {
    ...record,
    call: (t) => fromPanel(t, "tab_recording_start"),
    check: async (r, page, t) => {
      match(r.json.note, /has no sound/);
      equal((await fromPanel(t, "tab_recording_status")).recording, true);
      await sleep(1200);
      await paint(page, "rgb(0, 0, 255)");
      await sleep(1200);
      const reply = await stopped(t);
      const video = await played(t, page, reply);
      deepEqual(video.colors, ["red", "blue"]);
      equal(video.sound, false);
      ok(video.seconds > 1.8 && video.seconds < 6, `it lasts ${video.seconds} s`);
      const [width, height] = await page.eval("[innerWidth, innerHeight]");
      ok(Math.abs(video.width - width) <= 1 && Math.abs(video.height - height) <= 1, `the video is ${video.width}×${video.height}, the page ${width}×${height}`);
      // Freed once it is saved.
      await eventually(() => fromPanel(t, "tab_recording_status"), (now) => now.heldBytes === 0, "the recording is still in memory");
    },
  });
  chat("tab_recording_start", "goes on while the tab is in the background", {
    ...record,
    call: (t) => fromPanel(t, "tab_recording_start"),
    check: async (_, page, t) => {
      const { json } = await t.must("list_tabs", { all: true });
      const other = json.tabs.find((tab) => !tab.url.includes(t.key));
      await t.extension(`chrome.tabs.update(${other.id}, { active: true }).then(() => true)`);
      await eventually(() => page.eval("document.visibilityState"), (now) => now === "hidden", "the tab is still in front");
      // The user sees it outside the panel: on the toolbar icon and on the page.
      deepEqual(await toolbarIcon(t), ["REC", 'AutoDOM is recording the tab "Basic"']);
      const sign = () => page.eval(`document.getElementById("__bmcp_session_border_badge")?.textContent`);
      equal(await sign(), "REC");
      await sleep(600);
      await paint(page, "rgb(0, 0, 255)");
      await sleep(1200);
      const video = await stopped(t);
      await eventually(() => toolbarIcon(t), ([badge, title]) => badge === "" && !title.includes("recording"), "the icon still says that it records");
      equal(await sign(), "MCP");
      deepEqual((await played(t, page, video)).colors, ["red", "blue"]);
    },
  });
  media("finish_session", "a recording of the user's tab goes on, and the reply names it", {
    ...record,
    page: undefined,
    setup: undefined,
    alone: true,
    run: async (t) => {
      await t.must("navigate", { url: t.url("/form") });
      const url = t.url("/basic");
      await t.extension(`chrome.tabs.create({ url: ${JSON.stringify(url)}, active: true }).then(() => true)`);
      await eventually(() => t.page("/basic").eval("document.readyState").catch(() => ""), (now) => now === "complete", "the tab did not open");
      const { ok: started, error } = await t.driver.panel({ type: "CHAT_TOOL_CALL", tool: "tab_recording_start", params: {}, requestId: "e2e" });
      equal(started, true, error);
      return t.call("finish_session", {});
    },
    check: async (r, _, t) => {
      deepEqual(Object.keys(r.json.stillRecording ?? {}), ["tabId"], r.text); // the user's own tab: no more than that
      ok(!r.text.includes("Basic"), r.text);
      equal((await stopped(t)).stopReason, undefined);
    },
  });
  chat("tab_recording_start", "a background page that starts again takes the signs away", {
    ...record,
    call: (t) => fromPanel(t, "tab_recording_start"),
    check: async (_, page, t) => {
      const sign = () => page.eval(`document.getElementById("__bmcp_session_border_badge")?.textContent`);
      equal((await toolbarIcon(t))[0], "REC");
      equal(await sign(), "REC");
      await t.driver.restartBackground();
      await eventually(() => toolbarIcon(t), ([badge, title]) => badge === "" && !title.includes("recording"), "the icon still says that it records", 10000);
      await eventually(sign, (now) => now !== "REC", "the page still says that it is recorded");
      await t.session.mcp.waitForExtension();
      if (t.incognito) t.session.mcp.forgetSession(); // AutoDOM kept nothing of it
    },
  });
  chat("tab_recording_start", "stops by itself at the time and the size it was given", {
    ...record,
    call: (t) => fromPanel(t, "tab_recording_start", { maxDurationSec: 1 }),
    check: async (_, page, t) => {
      const over = () => eventually(() => t.driver.panel({ type: "CHAT_TOOL_CALL", tool: "tab_recording_status", params: {}, requestId: "e2e" }), (now) => now.recording === false, "it still records", 8000);
      await over();
      equal((await stopped(t)).stopReason, "duration cap");
      await fromPanel(t, "tab_recording_start", { maxBytes: 1000 });
      await over();
      const reply = await stopped(t);
      equal(reply.stopReason, "size cap");
      ok((await played(t, page, reply)).seconds >= 0);
    },
  });
  chat("tab_recording_stop", "when nothing is recorded: says so", {
    expectsError: true,
    call: (t) => fromPanel(t, "tab_recording_stop"),
    check: (r) => match(String(r.error), /no active recording/),
  });
}

// ─── workflows ───────────────────────────────────────────────
{
  const flows = inGroup("workflows", { page: "/form" });
  const definition = (t, path = "/form", name = `flow ${t.key}`, how) => ({
    name,
    steps: [
      { action: "navigate", url: t.elsewhereUrl(path, how) },
      { action: "fill", locator: { css: "#user" }, value: "Ada" },
      { action: "select", locator: { css: "#plan" }, value: "pro" },
      { action: "click", locator: { css: "#send" } },
    ],
  });
  const notSaved = { refused: /^INCOGNITO_NOT_SAVED: / };
  const save = async (t, path, how) => {
    const { json } = await t.elsewhere("workflow_save", { workflow: definition(t, path, undefined, how), parameterize: false });
    return json.workflow.id;
  };
  const sent = (page) => page.eval("sent.textContent");
  const wasSent = (page) => eventually(() => sent(page), (text) => text === "sent Ada pro", "the form was not sent");
  const act = async (t) => {
    await t.must("type_text", { selector: "#user", text: "Ada" });
    await t.must("select_option", { selector: "#plan", value: "pro" });
    await t.must("click", { selector: "#send" });
  };

  flows("workflow_record_start", "records what is done in the tab", {
    check: async (_, page, t) => {
      await act(t);
      await wasSent(page);
      const { json } = await t.must("workflow_record_stop", {});
      const actions = json.workflow.steps.map((s) => s.action);
      for (const action of ["fill", "select", "click"]) ok(actions.includes(action), `no ${action} in ${actions}`);
    },
    incognito: notSaved,
  });
  flows("workflow_record_stop", "a recorded flow can be replayed", {
    setup: async (t) => {
      await t.must("workflow_record_start", {});
      await act(t);
    },
    args: (t) => ({ name: `recorded ${t.key}`, save: true }),
    incognito: { setup: undefined, refused: /^No workflow recording in progress$/ }, // none can begin
    check: async (r, page, t) => {
      await t.must("navigate", { url: t.url("/form") });
      equal(await sent(page), "");
      const variables = Object.fromEntries((r.json.workflow.variables || []).map((v) => [v.name, v.default ?? v.value ?? "Ada"]));
      await t.must("workflow_run", { id: r.json.workflow.id, variables });
      await wasSent(page);
    },
  });
  flows("workflow_save", "keeps it, and mirrors it to disk", {
    args: (t) => ({ workflow: definition(t, undefined, undefined, null), parameterize: false }),
    check: async (r, _, t) => {
      const { json } = await t.must("workflow_get", { id: r.json.workflow.id });
      equal((json.workflow || json).steps.length, 4);
      ok(existsSync(join(t.home, ".autodom", "workflows", `${r.json.workflow.id}.json`)));
    },
    incognito: notSaved,
  });
  flows("workflow_list", "lists it", { setup: (t) => save(t), check: (r, _, t) => match(r.text, new RegExp(`flow ${t.key}`)) });
  flows("workflow_get", "returns the steps", { args: async (t) => ({ id: await save(t) }), check: (r) => match(r.text, /#send/) });
  flows("workflow_view", "shows the steps", { args: async (t) => ({ id: await save(t) }), check: (r, _, t) => match(r.text, new RegExp(`flow ${t.key}`)) });
  flows("workflow_delete", "it is gone", {
    args: async (t) => ({ id: await save(t) }),
    check: async (_, __, t) => ok(!(await t.must("workflow_list")).text.includes(`flow ${t.key}`)),
  });
  flows("workflow_export", "writes a Playwright test", {
    args: async (t) => ({ id: await save(t), format: "playwright", path: join(t.home, "tmp", "flow.spec.ts") }),
    check: (_, __, t) => match(readFileSync(join(t.home, "tmp", "flow.spec.ts"), "utf8"), /page\.goto/),
  });
  flows("workflow_run", "does the steps", {
    args: async (t) => ({ id: await save(t) }),
    check: (_, page) => wasSent(page),
  });
  flows("workflow_run_many", "runs each in its own tab", {
    args: async (t) => ({ runs: [{ id: await save(t, "/form?tab=1") }, { id: await save(t, "/form?tab=2") }], keepTabs: true }),
    check: async (r, page, t) => {
      deepEqual(r.json.runs.map((run) => run.status), ["passed", "passed"]);
      for (const tab of [1, 2]) await wasSent(t.page(`/form?tab=${tab}&${t.key}`));
      // Neither used the tab AutoDOM was working in.
      equal(await t.page(`/form?${t.key}`).eval("sent.textContent"), "");
    },
    cleanup: async (t) => {
      const { json } = await t.call("list_tabs", { all: true });
      for (const tab of json.tabs.filter((x) => x.url.includes("/form?tab="))) await t.extension(`chrome.tabs.remove(${tab.id}).then(() => true)`);
    },
  });
  const runOnce = async (t) => (await t.must("workflow_run", { id: await save(t) })).json.runId;
  flows("run_list", "lists the run", { setup: async (t) => void (t.session.state.run = await runOnce(t)), check: (r, _, t) => match(r.text, new RegExp(t.session.state.run)) });
  flows("run_get", "reports each step", { args: async (t) => ({ runId: await runOnce(t) }), check: (r) => equal((r.json.run || r.json).steps.length, 4) });
  flows("run_report_view", "shows the run", { args: async (t) => ({ runId: await runOnce(t) }), check: (r, _, t) => match(r.text, new RegExp(`flow ${t.key}`)) });
  flows("run_undo", "puts the typed value back", {
    args: async (t, page) => {
      const runId = await runOnce(t);
      equal(await valueOf(page, "user"), "Ada");
      return { runId };
    },
    check: async (_, page) => {
      equal(await valueOf(page, "user"), "");
      equal(await valueOf(page, "plan"), "free");
    },
  });
  flows("run_undo", "goes back to the page the run left", {
    page: "/basic",
    args: async (t) => {
      const workflow = { name: `leaves ${t.key}`, steps: [{ action: "click", locator: { css: "#next" } }] };
      return { runId: (await t.must("workflow_run", { workflow })).json.runId, include: ["navigation"] };
    },
    check: async (r, page) => {
      equal(r.json.undone, 1, r.text);
      await titled(page, "Basic");
    },
  });
  const startAndCancel = (steps, options) => async (t) => {
    const workflow = { name: `slow ${t.key}`, steps: steps(t) };
    const { json } = await t.must("workflow_run", { workflow, wait: false, ...options });
    await sleep(400);
    t.session.state.run = json.runId;
    return { runId: json.runId };
  };
  const isCancelled = (t) =>
    eventually(async () => (await t.call("run_get", { runId: t.session.state.run })).text, (text) => /"status":\s*"cancelled"/.test(text), "the run was not cancelled");
  flows("run_cancel", "stops a run between steps", {
    args: startAndCancel((t) => Array.from({ length: 40 }, (_, n) => ({ action: "navigate", url: t.url(`/form?wait=100&n=${n}`) }))),
    check: async (_, __, t) => {
      await isCancelled(t);
      ok(t.requests("/form").length < 40, "every step ran");
    },
  });
  flows("run_cancel", "stops a run that waits for an element", {
    args: startAndCancel(() => [{ action: "click", locator: { css: "#not-there" } }], { stepTimeoutMs: 15000 }),
    check: (_, __, t) => isCancelled(t),
  });
  flows("run_cancel", "an element that appears after that is not clicked", {
    page: "/basic",
    run: async (t, page) => {
      await page.eval(`void go.remove()`);
      const args = await startAndCancel(() => [{ action: "click", locator: { css: "#go" } }], { stepTimeoutMs: 15000 })(t);
      const start = Date.now();
      const reply = await t.call("run_cancel", args);
      await isCancelled(t);
      return { ...reply, ms: Date.now() - start };
    },
    check: async (r, page, t) => {
      ok(r.ms < 1500, `it took ${r.ms} ms`);
      await page.eval(`void document.body.insertAdjacentHTML("afterbegin", '<button id="go">Go</button>')`);
      await sleep(2500);
      ok(!(await events(page)).includes("click:go"), "the step still acted");
      const { json } = await t.must("run_get", { runId: t.session.state.run });
      match(json.steps[0].error, /cancelled before/);
    },
  });
  // The browser may keep the page that is left, with the step that waits in it, for "back".
  flows("workflow_run", "the page changes while a step waits: the step goes on in the new page", {
    page: "/basic",
    run: async (t, page) => {
      const workflow = { name: `leaves ${t.key}`, steps: [{ action: "fill", value: "Ada", locator: { css: "#user" } }] };
      const running = t.call("workflow_run", { workflow, stepTimeoutMs: 6000 });
      await sleep(700);
      await page.eval(`void setTimeout(() => (location.href = ${JSON.stringify(t.url("/form"))}))`); // by itself
      return running;
    },
    check: async (r, page) => {
      equal(r.json.status, "passed", r.text);
      equal(await valueOf(page, "user"), "Ada");
    },
  });
  flows("workflow_run", "a step waits while the user has taken the tab over, then acts once", {
    page: "/basic",
    run: async (t, page) => {
      await page.eval("void go.remove()");
      await toFront(t);
      const reply = await startAndCancel(() => [{ action: "click", locator: { css: "#go" } }], { stepTimeoutMs: 15000 })(t);
      await t.driver.panel({ type: "CHAT_TOOL_CALL", tool: "takeover_set", params: { on: true }, requestId: "e2e" });
      await page.eval(`void document.body.insertAdjacentHTML("afterbegin", '<button id="go">Go</button>')`);
      await sleep(1500);
      const during = await events(page);
      await t.driver.panel({ type: "CHAT_TOOL_CALL", tool: "takeover_set", params: { on: false }, requestId: "e2e" });
      return { ...reply, during };
    },
    check: async (r, page, t) => {
      deepEqual(r.during, [], "the step acted on the user's page");
      await eventually(async () => (await t.call("run_get", { runId: r.runId })).text, (text) => /"status":\s*"passed"/.test(text), "the run did not go on");
      deepEqual((await events(page)).filter((e) => e === "click:go"), ["click:go"]);
    },
    cleanup: (t) => fromPanel(t, "takeover_set", { on: false }),
  });
  // The field asks with a dialog when it changes, so the page cannot answer the run.
  flows("run_cancel", "a step that has acted counts as done and can be undone", {
    page: "/dialogs-late",
    args: startAndCancel(() => [{ action: "fill", value: "new", locator: { css: "#asks" } }, { action: "click", locator: { css: "#slow" } }], { stepTimeoutMs: 15000 }),
    check: async (_, page, t) => {
      await isCancelled(t);
      const { json: run } = await t.must("run_get", { runId: t.session.state.run });
      deepEqual([run.steps.length, run.steps[0].ok], [1, true], JSON.stringify(run.steps));
      await t.call("handle_dialog", { action: "accept" });
      await t.call("handle_dialog", { action: "accept" }); // the first reply may only name it
      await eventually(() => valueOf(page, "asks").catch(() => ""), (value) => value === "new", "the field was not filled");
      const { json: undone } = await t.must("run_undo", { runId: run.runId });
      equal(undone.undone, 1, JSON.stringify(undone));
      equal(await valueOf(page, "asks"), "before");
    },
  });

  flows("start_recording", "records the session", {
    check: async (_, __, t) => {
      await act(t);
      match((await t.must("get_recording")).text, /#send/);
    },
    cleanup: (t) => t.call("stop_recording"),
  });
  const recorded = async (t) => {
    await t.must("start_recording");
    await act(t);
  };
  flows("get_recording", "returns the actions", { setup: recorded, check: (r) => ok(r.json.actions.some((a) => a.description.includes("#send")), r.text.slice(0, 200)), cleanup: (t) => t.call("stop_recording") });
  flows("stop_recording", "nothing more is recorded", {
    setup: recorded,
    check: async (_, __, t) => {
      const before = (await t.must("get_recording", { last: 500 })).json;
      await t.must("click", { selector: "#terms" });
      const after = (await t.must("get_recording", { last: 500 })).json;
      ok(before.actions.length > 0, "nothing was recorded before");
      equal(after.actions.length, before.actions.length);
    },
  });
  flows("get_session_summary", "tells what happened", { setup: recorded, check: (r) => match(r.text, /click\(.*#send/), cleanup: (t) => t.call("stop_recording") });
  flows("workflow_from_recording", "turns it into a workflow", {
    setup: async (t) => {
      await recorded(t);
      await t.must("stop_recording");
    },
    args: (t) => ({ name: `from session ${t.key}` }),
    check: (r) => ok(r.json.workflow.steps.some((s) => s.action === "click"), r.text.slice(0, 200)),
  });

  const schedule = async (t) => {
    const { json } = await t.elsewhere("schedule_create", { workflowId: await save(t, undefined, "-by-schedule"), name: `plan ${t.key}`, every: 60 });
    return (json.schedule || json).id;
  };
  const schedules = async (t) => (await t.must("schedule_list")).text;
  const alarms = (t) => t.extension("chrome.alarms.getAll().then((all) => all.map((a) => a.name))");
  flows("schedule_create", "sets a browser alarm", {
    args: async (t) => ({ workflowId: await save(t, undefined, "-by-schedule"), name: `plan ${t.key}`, every: 60 }),
    check: async (r, _, t) => {
      const { id } = r.json.schedule || r.json;
      ok((await alarms(t)).some((name) => name.includes(id)), `no alarm for ${id}`);
    },
    incognito: notSaved,
  });
  flows("schedule_list", "lists it with its next run", { setup: schedule, check: (r, _, t) => match(r.text, new RegExp(`plan ${t.key}[\\s\\S]*next|next[\\s\\S]*plan ${t.key}`, "i")) });
  flows("schedule_update", "runNow does the steps", {
    args: async (t) => ({ id: await schedule(t), runNow: true }),
    // It runs in a tab that closes, so the form's own message to the server tells.
    check: (_, __, t) => eventually(async () => t.requests("/api/save").map((x) => x.body), (sentForms) => String(sentForms) === "sent Ada pro", "the form was not sent once"),
  });
  flows("schedule_delete", "it and its alarm are gone", {
    args: async (t) => {
      t.session.state.schedule = await schedule(t);
      ok((await alarms(t)).some((name) => name.includes(t.session.state.schedule)), "there was no alarm to delete");
      return { id: t.session.state.schedule };
    },
    check: async (_, __, t) => {
      ok(!(await schedules(t)).includes(`plan ${t.key}`));
      ok(!(await alarms(t)).some((name) => name.includes(t.session.state.schedule)));
    },
  });
}

// ─── server: approvals, scripts, diagnostics, aliases ────────
{
  const server = inGroup("server", { page: "/basic" });

  server("run_code", "drives the page from the sandbox", {
    args: { code: `await autodom.click({ selector: "#go" }); const info = await autodom.get_page_info({}); return info.title;` },
    check: async (r, page) => {
      match(r.text, /Basic/);
      await sawEvent(page, "click:go");
    },
  });
  server("run_code", "page.eval runs in the page", { args: { code: `return await page.eval(() => document.title)` }, check: (r) => match(r.text, /Basic/) });
  server("code_api", "describes a tool", { args: { tools: ["click"] }, check: (r) => match(r.text, /click\(p\?: \{[\s\S]*selector\?: string/) });
  server("use_tool", "calls the named tool", {
    args: { name: "set_attribute", args: { selector: "#go", attribute: "data-via", value: "use_tool" } },
    check: async (_, page) => equal(await page.eval(`document.getElementById("go").dataset.via`), "use_tool"),
  });

  const script = async (t) => {
    const { json } = await t.elsewhere("script_save", { name: `script ${t.key}`, code: `await autodom.click({ selector: "#go" }); return "clicked";` });
    return (json.script || json).id;
  };
  server("script_save", "can be run by id", {
    args: (t) => ({ name: `script ${t.key}`, code: `await autodom.click({ selector: "#go" }); return "clicked";` }),
    check: async (r, page, t) => {
      await t.must("run_code", { script: (r.json.script || r.json).id });
      await sawEvent(page, "click:go");
    },
    incognito: { refused: /^INCOGNITO_NOT_SAVED: .*Save the script/ },
  });
  server("script_list", "lists it", { setup: script, check: (r, _, t) => match(r.text, new RegExp(`script ${t.key}`)) });
  server("script_get", "returns the code", { args: async (t) => ({ id: await script(t) }), check: (r) => match(r.text, /autodom\.click/) });
  server("script_delete", "it is gone", {
    args: async (t) => ({ id: await script(t) }),
    check: async (_, __, t) => ok(!(await t.must("script_list")).text.includes(`script ${t.key}`)),
  });

  // A rule of the user's own ("ask before writing on localhost") holds the call.
  const RULES = "autodom.approvalRules";
  const askOnLocalhost = async (t) => {
    await t.must("navigate", { url: t.url("/basic", "localhost") });
    await t.extension(`chrome.storage.local.set({ "${RULES}": [{ match: "localhost", tier: "write", policy: "ask" }] })`);
  };
  const forgetRules = (t) => t.extension(`chrome.storage.local.remove("${RULES}")`);
  const held = async (t, page) => {
    const { json, text } = await t.call("click", { selector: "#go" });
    ok(json?.confirmId, `the click was not held: ${text.slice(0, 200)}`);
    ok(!(await events(page)).includes("click:go"), "the click ran before it was confirmed");
    t.session.state.held = json.confirmId;
    return { confirmId: json.confirmId };
  };
  const approval = (tool, name, test) => server(tool, name, { page: undefined, setup: askOnLocalhost, cleanup: forgetRules, ...test });
  approval("confirm_action", "runs the held click once the user approved it", {
    args: async (t, page) => {
      const args = await held(t, page);
      ok((await t.call("confirm_action", args, { timeout: 40000 })).json.waitingForUser, "it ran without the user's answer");
      equal((await answerInPanel(t, args.confirmId)).domain, "localhost");
      return args;
    },
    check: (_, page) => sawEvent(page, "click:go"),
  });
  approval("cancel_action", "the held click never runs", {
    args: held,
    check: async (_, page, t) => {
      // Cancelled means gone: confirming it afterwards is refused and clicks nothing.
      const { error } = await t.call("confirm_action", { confirmId: t.session.state.held });
      match(String(error), /No pending confirmation/);
      await sleep(300);
      ok(!(await events(page)).includes("click:go"));
    },
  });
  // As the user is told: they open the sidebar themselves, read the question and press a button.
  const TOOLBAR_ICON = "#autodom_eziocode_github_io-BAP";
  const inQuestion = (label) => `[...document.querySelectorAll("#approvalArea button")].find((b) => b.textContent === "${label}")`;
  const userOpens = {
    "the toolbar icon": (t) => t.driver.clickBrowser(TOOLBAR_ICON),
    "Alt+Shift+K": (t) => t.driver.pressKeys("Alt+Shift+K"),
    "Alt+Shift+L": (t) => t.driver.pressKeys("Alt+Shift+L"),
  };
  for (const [way, open] of Object.entries(userOpens)) {
    approval("confirm_action", `the user opens the sidebar with ${way}, and only their answer runs the click`, {
      browsers: ["firefox"],
      alone: true,
      run: async (t) => {
        const page = t.page(t.key);
        const refused = await held(t, page);
        equal(await t.driver.sidebar.isOpen(), false);
        await open(t);
        await eventually(t.driver.sidebar.isOpen, Boolean, `${way} did not open the sidebar`);
        if (way === "Alt+Shift+L") {
          const prompt = () => t.driver.sidebar.eval(`document.getElementById("__autodom_chat_input")?.value`);
          await eventually(() => t.driver.sidebar.eval("document.activeElement?.id"), (id) => id === "__autodom_chat_input", "the cursor is not in the prompt");
          // Firefox leaves the keyboard with the page: no add-on can move it into a sidebar.
          await t.driver.sidebar.click(`document.getElementById("__autodom_chat_input")`);
          const tips = await t.driver.sidebar.eval(`document.querySelector(".welcome-tips-body").textContent.replace(/\\s+/g, " ")`);
          match(tips, /Toggle panel Alt\+Shift\+K Go to the prompt Alt\+Shift\+L, then click it/);
          ok(!tips.includes("Ctrl"), tips);
          for (const key of "/help") await t.driver.pressKeys(key);
          await eventually(prompt, (value) => value === "/help", "what the user types does not reach the prompt");
          await t.driver.pressKeys("Enter");
          await eventually(() => t.driver.sidebar.eval("document.body.textContent"), (text) => text.includes("Alt+Shift+K — Toggle sidebar") && !text.includes("Ctrl+Shift+K"), "/help names other shortcuts");
        }
        await t.driver.sidebar.click(inQuestion("Reject"));
        match((await t.call("confirm_action", refused)).json.message, /The user rejected click; it did not run/);
        ok(!(await events(page)).includes("click:go"), "the click ran although the user rejected it");
        const wanted = await held(t, page);
        match(await t.driver.sidebar.eval(`document.getElementById("approvalArea").textContent`), /wants to run click on localhost/);
        await t.driver.sidebar.click(inQuestion("Approve"));
        return t.call("confirm_action", wanted);
      },
      check: async (_, page, t) => {
        await sawEvent(page, "click:go");
        if (way === "Alt+Shift+L") return;
        await open(t);
        await eventually(t.driver.sidebar.isOpen, (now) => now === false, `${way} did not close the sidebar`);
      },
    });
  }
  approval("confirm_action", "a click on the notification says how to open the sidebar, which Firefox refuses it", {
    browsers: ["firefox"],
    alone: true,
    run: async (t) => {
      const wanted = await held(t, t.page(t.key));
      const note = (accept, what) => eventually(() => t.driver.notifications(), (now) => accept.test(now["autodom.approval"] ?? ""), what);
      // The system keeps these: in incognito the site is not in it.
      await note(t.incognito ? /wants to run click\. Click the AutoDOM icon in the toolbar to answer/ : /wants to run click on localhost\. Click the AutoDOM icon in the toolbar to answer/, "no notification");
      await t.driver.notifications("autodom.approval");
      await note(/did not open from here\. Click the AutoDOM icon in the toolbar to answer/, "the refusal was not told");
      equal(await t.driver.sidebar.isOpen(), false);
      await t.driver.clickBrowser(TOOLBAR_ICON);
      await eventually(t.driver.sidebar.isOpen, Boolean, "the icon did not open the sidebar");
      await t.driver.sidebar.click(inQuestion("Approve"));
      const reply = await t.call("confirm_action", wanted);
      equal((await t.driver.notifications())["autodom.approval"], undefined);
      return reply;
    },
    check: (_, page) => sawEvent(page, "click:go"),
  });
  approval("approval_rules", "shows the user's rule", { check: (r) => match(r.text, /localhost/) });
  // The panel's side of it, which no agent may call.
  const asPanel = (tool, params) => async (t) => {
    const reply = await fromPanel(t, tool, params);
    return { json: reply, text: JSON.stringify(reply) ?? "", images: [], error: reply?.error };
  };
  approval("approval_rules_get", "gives the panel the rule", { run: asPanel("approval_rules_get"), check: (r) => equal(r.json.rules[0].match, "localhost") });
  approval("approval_rules_set", "a rule set in the panel blocks the agent", {
    run: asPanel("approval_rules_set", { rules: [{ match: "localhost", tier: "write", policy: "deny" }] }),
    check: async (_, page, t) => {
      match(String((await t.call("click", { selector: "#go" })).error), /approval rule/);
      ok(!(await events(page)).includes("click:go"));
    },
  });
  server("takeover_set", "the agent waits until the user hands the tab back", {
    run: asPanel("takeover_set", { on: true }),
    check: async (_, page, t) => {
      match(String((await t.call("click", { selector: "#go" })).error), /USER_TAKEOVER/);
      deepEqual(await events(page), []);
      await fromPanel(t, "takeover_set", { on: false });
      await t.must("click", { selector: "#go" });
      await sawEvent(page, "click:go");
    },
    cleanup: (t) => fromPanel(t, "takeover_set", { on: false }),
  });

  server("get_tool_tiers", "gives a tier for each tool", { check: (r) => deepEqual([r.json.tiers.get_page_info, r.json.tiers.click, r.json.tiers.navigate], ["read", "write", "destructive"]) });
  server("audit_query", "has the click that just ran", {
    setup: (t) => t.must("click", { selector: "#go", text: t.key }),
    args: { tool: "click", limit: 5 },
    check: (r, _, t) => {
      const entry = r.json.entries.find((e) => JSON.stringify(e.params).includes(t.key));
      equal(entry?.decision, "executed");
    },
    incognito: {
      check: (r, _, t) => {
        ok(!r.text.includes(t.key), r.text);
        const [{ ts, ...entry }] = r.json.entries;
        ok(ts);
        deepEqual(entry, { tool: "click", incognito: true });
      },
    },
  });
  server("autodom_diagnostics", "sees server and extension", {
    check: (r, _, t) => {
      ok(r.json.extension && !r.json.extension.error, r.text.slice(0, 200));
      match(r.text, new RegExp(String(t.port)));
    },
  });
  server("token_stats", "counts the call that just ran", {
    setup: async (t) => {
      await t.must("token_stats", { reset: true });
      await t.must("click", { selector: "#go" });
    },
    check: (r) => match(r.text, /^click \| 1 \|/m),
  });
  server("recall", "an unknown id is refused", { args: { id: "ffffff" }, expectsError: true, check: (r) => match(r.text, /no entry "ffffff"/) });
  server("recall", "returns what was cut", {
    setup: (_, page) => page.eval(`void document.body.insertAdjacentHTML("beforeend", Array.from({ length: 3000 }, (_, i) => "<p>row " + i + " of a long page</p>").join(""))`),
    args: async (t) => {
      const { text } = await t.must("extract_text", {});
      const id = /recall \{id:"([0-9a-f]+)"/.exec(text)?.[1] || /recall \{id:\\"([0-9a-f]+)/.exec(text)?.[1];
      ok(id, `no recall id in ${text.slice(-200)}`);
      return { id, grep: "row 1500 " };
    },
    check: (r) => match(r.text, /row 1500 of a long page/),
  });

  // The chat queue: with no panel request waiting, both have one defined answer.
  server("get_pending_chat_requests", "none are waiting", { check: (r) => deepEqual([r.json.pendingCount, r.json.requests], [0, []]) });
  server("respond_to_chat", "an unknown request is refused", { args: { requestId: 999999, response: "hi" }, expectsError: true, check: (r) => match(String(r.error), /No pending request with ID 999999/) });

  // browser_* names: one case each, because the tools behind them have their own.
  const text = (pattern) => (r) => match(r.text, pattern);
  for (const [tool, args, check, more] of [
    ["browser_navigate", (t) => ({ url: t.url("/second") }), async (_, page) => equal(await page.eval("document.title"), "Second")],
    ["browser_navigate_back", {}, (_, page) => titled(page, "Basic"), { setup: (t) => t.must("navigate", { url: t.url("/second") }) }],
    ["browser_snapshot", {}, text(/Go/)],
    ["browser_click", { selector: "#go" }, (_, page) => sawEvent(page, "click:go")],
    ["browser_type", { selector: "#name", text: "Ada", submit: true }, async (_, page) => {
      equal(await valueOf(page, "name"), "Ada");
      await sawEvent(page, "keydown:name:Enter");
    }],
    ["browser_hover", { selector: "#go" }, (_, page) => sawEvent(page, "mouseover:go")],
    ["browser_press_key", { key: "a", selector: "#name" }, (_, page) => sawEvent(page, "keydown:name:a")],
    ["browser_select_option", { selector: "#colour", values: ["b"] }, async (_, page) => equal(await valueOf(page, "colour"), "b")],
    ["browser_drag", { startTarget: "#drag", endTarget: "#drop" }, async (_, page) => equal(await page.eval(`document.getElementById("drop").textContent`), "dropped")],
    ["browser_take_screenshot", {}, (r) => equal(r.images.length, 1)],
    ["browser_console_messages", {}, text(/fixture log/), {
      page: "/network",
      setup: async (t) => {
        await t.must("get_console_logs");
        await t.must("click", { selector: "#log" });
      },
      cleanup: (t) => t.call("get_console_logs", { stop: true }),
    }],
    ["browser_network_requests", { urlPattern: "/api/item" }, text(/\/api\/item\?/), {
      page: "/network",
      setup: async (t, page) => {
        await t.must("get_network_requests");
        await t.must("click", { selector: "#get" });
        await eventually(() => page.eval("replies.length"), Boolean, "no reply");
      },
      cleanup: (t) => t.call("get_network_requests", { stop: true }),
    }],
    ["browser_resize", { width: 500, height: 600 }, async (_, page) => deepEqual(await page.eval("[innerWidth, innerHeight]"), [500, 600]), { cleanup: (t) => t.call("emulate", { reset: true }) }],
    ["browser_tabs", { action: "list" }, (r, _, t) => match(r.text, new RegExp(t.key))],
    ["browser_wait_for", {}, undefined, untilShown("browser_wait_for", { text: "Late text", timeout: 6000 })],
    ["browser_evaluate", { function: "() => document.title" }, text(/Basic/)],
    ["browser_close", {}, async (_, page) => equal(await page.exists(), false)],
  ]) {
    server(tool, "does what the tool behind it does", { args, check, ...more });
  }
}

// ─── lifecycle ───────────────────────────────────────────────
{
  const lifecycle = inGroup("lifecycle", { page: "/basic", alone: true });
  const worksAgain = async (t) => {
    await t.session.mcp.waitForExtension(40000);
    // A restarted browser or server has no tab to act on until one is opened.
    await t.call("navigate", { url: t.url("/basic?again") });
    return t.call("click", { selector: "#go" });
  };
  const clicked = (_, __, t) => sawEvent(t.page("/basic?again"), "click:go");

  lifecycle("click", "after the link was idle", {
    run: async (t) => {
      await sleep(t.idleMs);
      return t.call("click", { selector: "#go" });
    },
    check: (_, page) => sawEvent(page, "click:go"),
  });
  lifecycle("click", "after the server restarted", {
    run: async (t) => {
      await t.session.restartServer();
      return worksAgain(t);
    },
    check: clicked,
  });
  lifecycle("click", "after the browser restarted", {
    run: async (t) => {
      await t.driver.restart();
      return worksAgain(t);
    },
    check: clicked,
  });
  // The helper is started by Firefox, finds no bridge and starts one, and the next
  // server joins it. Killing the server leaves the lock file of a dead bridge behind.
  lifecycle("click", "after the helper started a bridge by itself", {
    browsers: ["firefox"],
    run: async (t) => {
      const before = t.session.bridgeLock()?.pid;
      await t.session.mcp.close();
      await eventually(() => t.session.bridgeLock()?.pid, (pid) => pid && pid !== before, "the helper started no bridge", 60000);
      await t.session.startServer();
      return worksAgain(t);
    },
    check: clicked,
  });
  lifecycle("autodom_diagnostics", "without the native helper the panel names the fix, which works", {
    browsers: ["firefox"],
    page: undefined,
    unlinked: true,
    run: async (t) => {
      // The settings view as the panel shows it: popup.html in a frame.
      const shown = await t.extension(`(async () => {
        const frame = document.body.appendChild(document.createElement("iframe"));
        frame.src = "/popup/popup.html?embedded=1";
        const read = (id) => frame.contentDocument?.getElementById(id)?.textContent || "";
        for (let i = 0; i < 100 && !read("statusDetail").includes("setup"); i++) await new Promise((r) => setTimeout(r, 50));
        return [read("statusLabel"), read("statusDetail")];
      })()`);
      deepEqual(shown, ["Set up AutoDOM", "Run `autodom setup`."]);
      // The add-on finds the helper by itself: Firefox needs no restart.
      t.driver.registerHelper();
      await t.session.mcp.waitForExtension(40000);
      return t.call("autodom_diagnostics");
    },
    check: (r) => ok(r.json.extension && !r.json.extension.error, r.text.slice(0, 200)),
  });
  lifecycle("schedule_list", "a schedule and its alarm survive a browser restart", {
    run: async (t) => {
      const workflow = { name: "kept", steps: [{ action: "navigate", url: t.elsewhereUrl("/second", "-by-schedule") }] };
      const { json: saved } = await t.elsewhere("workflow_save", { workflow });
      const { json: created } = await t.elsewhere("schedule_create", { workflowId: saved.workflow.id, name: "kept plan", every: 60 });
      t.session.state.schedule = created.schedule.id;
      await t.driver.restart();
      await t.session.mcp.waitForExtension(40000);
      return t.call("schedule_list");
    },
    check: async (r, _, t) => {
      match(r.text, /kept plan/);
      const names = await t.extension("chrome.alarms.getAll().then((all) => all.map((a) => a.name))");
      ok(names.some((name) => name.includes(t.session.state.schedule)), `alarms: ${names.join(", ")}`);
    },
  });
}

// A fixed amount of work, in ms. Best of three, so a busy machine does not decide it.
const SPIN = `(() => { let best = Infinity; for (let n = 0; n < 3; n++) { const at = performance.now(); let x = 0; for (let i = 0; i < 2e7; i++) x += i % 7; best = Math.min(best, performance.now() - at + x * 0); } return Math.round(best * 10) / 10; })()`;

for (const [index, test] of cases.entries()) {
  const same = cases.findIndex((other) => other.tool === test.tool && other.name === test.name);
  if (same !== index) throw new Error(`two cases are called "${test.tool} | ${test.name}"`);
}
