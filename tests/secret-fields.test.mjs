// What a user typed into a password field does not reach an agent, whichever tool read
// it, and nothing else in a result changes.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { loadSw, panelSender, plain } from "./helpers/sw-harness.mjs";

const ctx = {};
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(readFileSync(new URL("../extension/background/secret-fields.js", import.meta.url), "utf8"), ctx);
const { collectSecrets, hideUnchecked, hideValues, mayHoldValue } = ctx.AutoDOMSecretFields;
const hide = (result, ...secrets) => plain(hideValues(result, secrets));
const PW = "hunter2-correct horse";
const HIDDEN = `[hidden, ${PW.length} characters]`;

test("a value from any read tool is hidden, at any depth", () => {
  for (const [name, result, want] of [
    ["check_element_state", { exists: true, tag: "input", value: PW }, { exists: true, tag: "input", value: HIDDEN }],
    ["query_elements", { count: 1, items: [{ tag: "input", value: PW }] }, { count: 1, items: [{ tag: "input", value: HIDDEN }] }],
    ["get_dom_state", { elements: { 0: { tag: "input", type: "password", value: PW } } }, { elements: { 0: { tag: "input", type: "password", value: HIDDEN } } }],
    ["extract_data", [{ user: "ada", login: PW }], [{ user: "ada", login: HIDDEN }]],
    ["execute_code", { success: true, result: PW }, { success: true, result: HIDDEN }],
    ["type_text", { success: true, value: PW, tag: "input" }, { success: true, value: HIDDEN, tag: "input" }],
  ]) {
    assert.deepEqual(hide(result, PW), want, name);
  }
  assert.equal(hide(PW, PW), HIDDEN, "a bare string");
  // Tools cut long values.
  const long = "x7".repeat(60);
  assert.equal(hide({ value: long.slice(0, 80) }, long).value, "[hidden, 120 characters]");
});

test("value attributes in HTML and in text snapshots are hidden, quoted or not", () => {
  const html = `<form><input type="password" value="a&quot;b&amp;c"><input value='${PW}'><input value=ok><b data-value="${PW}">x</b></form>`;
  assert.equal(
    hide({ html }, PW, 'a"b&c').html,
    `<form><input type="password" value="[hidden, 5 characters]"><input value="${HIDDEN}"><input value=ok><b data-value="${HIDDEN}">x</b></form>`,
  );
  const snap = `- textbox "Card" [ref=e3] value=${JSON.stringify(PW)}\n- textbox "Name" value="ada"`;
  assert.equal(hide({ snapshot: snap }, PW).snapshot, `- textbox "Card" [ref=e3] value="${HIDDEN}"\n- textbox "Name" value="ada"`);
  assert.equal(hide({ html: "<input value=s3cret>" }, "s3cret").html, '<input value="[hidden, 6 characters]">');
});

test("a password that is a common word leaves the page's text alone", () => {
  const page = {
    title: "test", url: "https://a.test/test", name: "test", text: "test", label: "test", id: "test",
    snapshot: 'heading "test"\nthis is a test', items: [{ text: "a test", tag: "input", value: "test" }],
  };
  const got = hide(page, "test");
  assert.equal(got.items[0].value, "[hidden, 4 characters]");
  got.items[0].value = "test";
  assert.deepEqual(got, page);
});

test("nothing to hide: the result comes back as it is", () => {
  const r = { value: "ada", items: [1, null, true, { value: "" }] };
  assert.equal(hideValues(r, []), r);
  assert.equal(hideValues(r, ["", PW]), r, "an empty field hides nothing");
  assert.equal(hideValues(null, [PW]), null);
});

test("a result that cannot hold a field's value costs no look at the page", () => {
  for (const r of [null, true, { success: true, url: "https://a.test", title: "A" }, { success: true, screenshot: "data:image/png;base64,AAAA" }, { error: "Element not found: #a" }, { success: true, key: "Tab", container: "page", documentId: "CA9A" }]) {
    assert.equal(mayHoldValue(r), false, JSON.stringify(r));
  }
  for (const r of ["text", { value: "x" }, { items: [{ value: "x" }] }, { html: "<input value=a>" }, { result: "x" }, [{ price: "3" }]]) {
    assert.equal(mayHoldValue(r), true, JSON.stringify(r));
  }
});

// ── The page side ──────────────────────────────────────────
const field = (attrs, value, extra = {}) => ({ type: "text", name: "", id: "", autocomplete: "", value, ...attrs, ...extra });
const doc = (fields, hosts = []) => ({ querySelectorAll: (q) => (q === "*" ? [...fields, ...hosts] : fields) });
const collect = (document) => {
  ctx.document = document;
  return plain(collectSecrets());
};

test("which fields are secret", () => {
  for (const f of [
    { type: "password" }, { autocomplete: "current-password" }, { autocomplete: "section-a new-password" }, { autocomplete: "one-time-code" },
    { autocomplete: "cc-number" }, { autocomplete: "cc-csc" }, { name: "password" }, { name: "userPassword" }, { id: "login_passwd" },
    { name: "cvv" }, { id: "card-number" }, { name: "cardNumber" }, { name: "otp" }, { name: "pin" }, { name: "securityCode" },
  ]) {
    assert.deepEqual(collect(doc([field(f, "v")])), ["v"], JSON.stringify(f));
  }
  for (const f of [
    { name: "shipping" }, { name: "passport" }, { name: "opinion" }, { name: "email" }, { autocomplete: "username" }, { name: "pinned" },
    { type: "hidden", name: "password" }, { type: "checkbox", name: "show_password" }, { type: "submit", name: "password" },
  ]) {
    assert.deepEqual(collect(doc([field(f, "v")])), [], JSON.stringify(f));
  }
});

test("empty fields count for nothing; open shadow roots are searched", () => {
  const inner = doc([field({ type: "password" }, "deep")]);
  assert.deepEqual(collect(doc([field({ type: "password" }, ""), field({ type: "password" }, "top")], [{ shadowRoot: inner }])), ["top", "deep"]);
});

// ── In the worker ──────────────────────────────────────────
async function worker({ secrets = [PW], fail = false, read } = {}) {
  const looks = [];
  const sw = loadSw();
  await new Promise((r) => setTimeout(r, 25));
  await sw.tool("pin_tab", { tabId: 1 });
  sw.chrome.scripting.executeScript = async (o) => {
    if (o.func?.name === "collectSecrets") {
      looks.push(plain(o.target));
      if (fail) return new Promise(() => {});
      return secrets.map((s) => ({ result: [s] }));
    }
    return [{ result: read }];
  };
  return { sw, looks };
}

test("every caller's result goes through it, frames included", async () => {
  const read = { exists: true, value: PW };
  const { sw, looks } = await worker({ read });
  assert.equal((await sw.tool("check_element_state", { selector: "#pw" })).result.value, HIDDEN, "an MCP client");
  assert.deepEqual(looks, [{ tabId: 1, allFrames: true }]);
  const agent = plain(await sw.run('executeAgentTool("check_element_state", { selector: "#pw" }, _makeCallContext({ origin: "agent", tabId: 1, windowId: 1 }))').catch((e) => ({ error: String(e) })));
  assert.ok(!JSON.stringify(agent).includes(PW), `the chat agent: ${JSON.stringify(agent)}`);
  const typed = await new Promise((resolve) => {
    for (const fn of sw.chrome.runtime.onMessage.listeners) fn({ type: "CHAT_TOOL_CALL", tool: "check_element_state", params: { selector: "#pw" } }, panelSender(sw.chrome), resolve);
  });
  assert.equal(typed.value, HIDDEN, "a command in the side panel");
});

test("a call that names no tab is checked on the tab it used", async () => {
  const { sw, looks } = await worker({ read: { exists: true, value: PW } });
  const r = plain(await sw.run('_runToolHandler("check_element_state", TOOL_HANDLERS.get("check_element_state"), { selector: "#pw" }, _makeCallContext({ origin: "panel" }))'));
  assert.equal(r.value, HIDDEN);
  assert.equal(looks.length, 1);
  const source = readFileSync(new URL("../extension/background/service-worker.js", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
  assert.equal(source.match(/[^_\w]handler\(/g).length, 1, "handlers are called in _runToolHandlerRaw only");
});

test("a page that does not answer: field values are hidden, and the call does not hang", async () => {
  const { sw } = await worker({ fail: true, read: { exists: true, value: "anything", text: "Name" } });
  const t0 = Date.now();
  const { result } = await sw.tool("check_element_state", { selector: "#pw" });
  assert.match(result.value, /hidden/);
  assert.equal(result.text, "Name");
  assert.ok(Date.now() - t0 < 2500, `${Date.now() - t0} ms`);
});

test("what `keep` names stays as it is, also where an error quotes it", () => {
  const dialog = { type: "confirm", message: 'value="hunter2"?' };
  const keep = (v) => v === dialog;
  const result = { page_changes: { dialog }, error: `Another one is open: confirm "${dialog.message}". <input value="hunter2">`, other: { message: dialog.message } };
  for (const out of [hideUnchecked(result, keep), hideValues(result, ["hunter2"], keep)]) {
    assert.equal(out.page_changes.dialog, dialog, "the object itself");
    assert.ok(out.error.startsWith(`Another one is open: confirm "${dialog.message}". <input value="[hidden`), out.error);
    assert.doesNotMatch(out.other.message, /hunter2/, "only there");
  }
  assert.equal(mayHoldValue({ page_changes: { dialog } }, keep), false);
});
