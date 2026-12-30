// Domain limits (AUTODOM_ALLOWED_DOMAINS / AUTODOM_BLOCKED_DOMAINS). The rules exist
// twice: the server checks a call's explicit target, the extension also checks the
// page in the tab. One table runs against both copies so they cannot drift apart.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import * as server from "../server/domain-policy.js";

const ctx = { chrome: { storage: {} }, setTimeout, clearTimeout, URL };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(readFileSync(new URL("../extension/background/action-gate.js", import.meta.url), "utf8"), ctx);
const extension = ctx.AutoDOMActionGate.domainLimits;
const plain = (v) => JSON.parse(JSON.stringify(v ?? null));

const BLOCK = { allow: [], block: ["blocked.test"] };
const ALLOW = { allow: ["ok.test"], block: [] };
const BOTH = { allow: ["ok.test"], block: ["admin.ok.test"] };

// [limits, tool, params, page in the tab, refused?]
const CASES = [
  // The page decides for anything that acts on it.
  [BLOCK, "click", { selector: "#a" }, "https://blocked.test/x", true],
  [BLOCK, "type_text", { text: "a" }, "https://sub.blocked.test/", true],
  [BLOCK, "execute_code", { code: "1" }, "https://blocked.test/", true],
  [BLOCK, "click", { selector: "#a" }, "https://notblocked.test/", false],
  [BLOCK, "click", { selector: "#a" }, "https://ok.test/?u=blocked.test", false],
  [ALLOW, "click", {}, "https://ok.test/", false],
  [ALLOW, "click", {}, "https://a.b.ok.test/", false],
  [ALLOW, "click", {}, "https://other.test/", true],
  [ALLOW, "click", {}, "https://ok.test.evil.test/", true],
  [ALLOW, "click", {}, "file:///etc/hosts", true],
  [ALLOW, "click", {}, "data:text/html,hi", true],
  [ALLOW, "click", {}, "about:blank", false],
  [BLOCK, "click", {}, "file:///etc/hosts", false],
  [BOTH, "click", {}, "https://admin.ok.test/", true],
  [BOTH, "click", {}, "https://ok.test/", false],
  // A stray url on a page tool does not redirect the check.
  [BLOCK, "click", { url: "https://ok.test/" }, "https://blocked.test/", true],
  // The same host written in other ways.
  [BLOCK, "navigate", { url: "HTTP://Blocked.TEST/" }, "about:blank", true],
  [BLOCK, "navigate", { url: "  https://blocked.test" }, "about:blank", true],
  [BLOCK, "navigate", { url: "https://blocked.test./" }, "about:blank", true],
  [BLOCK, "navigate", { url: "https://blocked.test:8443/" }, "about:blank", true],
  [BLOCK, "navigate", { url: "https://user:pw@blocked.test/" }, "about:blank", true],
  [BLOCK, "navigate", { url: "blocked.test/login" }, "about:blank", true],
  [BLOCK, "navigate", { url: "blocked.test:8080" }, "about:blank", true],
  [BLOCK, "navigate", { url: "view-source:https://blocked.test/" }, "about:blank", true],
  [BLOCK, "click", {}, "blob:https://blocked.test/0b1c", true],
  // Tools that name a target are judged by it, so an agent can leave a blocked page.
  [BLOCK, "navigate", { url: "https://ok.test/" }, "https://blocked.test/", false],
  [BLOCK, "open_new_tab", { url: "https://blocked.test/" }, "https://ok.test/", true],
  [BLOCK, "browser_tabs", { action: "new", url: "https://blocked.test/" }, "https://ok.test/", true],
  [BLOCK, "navigate", { action: "back" }, "https://blocked.test/", false],
  [BLOCK, "navigate", { action: "reload" }, "https://blocked.test/", true],
  [BLOCK, "navigate", { action: "reload", url: "https://ok.test/" }, "https://blocked.test/", true],
  [ALLOW, "navigate", { url: "file:///etc/hosts" }, "https://ok.test/", true],
  [ALLOW, "open_new_tab", {}, "https://other.test/", false],
  [BLOCK, "close_tab", { tabId: 1 }, "https://blocked.test/", false],
  [BLOCK, "switch_tab", { tabId: 1 }, "https://blocked.test/", false],
  [BLOCK, "set_cookie", { name: "a", value: "b", url: "https://blocked.test/" }, "https://ok.test/", true],
  [BLOCK, "set_cookie", { name: "a", value: "b" }, "https://blocked.test/", true],
  [BLOCK, "fetch_page_source", { url: "https://blocked.test/api", method: "POST" }, "https://ok.test/", true],
  // Containers: their steps are checked one by one.
  [BLOCK, "batch_actions", { actions: [] }, "https://blocked.test/", false],
  [BLOCK, "workflow_run", { id: "w" }, "https://blocked.test/", false],
  // A tool added later acts on the page unless someone says otherwise.
  [BLOCK, "a_tool_added_later", {}, "https://blocked.test/", true],
];

for (const [name, impl] of [["server", server], ["extension", extension]]) {
  test(`${name}: every case in the table`, () => {
    for (const [limits, tool, params, tabUrl, refused] of CASES) {
      const r = plain(impl.checkCall(limits, { tool, params, tier: "write", tabUrl }));
      const label = `${tool} ${JSON.stringify(params)} on ${tabUrl} with ${JSON.stringify(limits)}`;
      assert.equal(!!r, refused, label);
      if (r) {
        assert.equal(r.blocked, true, label);
        assert.match(r.error, /AUTODOM_(BLOCKED|ALLOWED)_DOMAINS/, label);
      }
    }
  });

  test(`${name}: reads that reach a site no tab shows are covered`, () => {
    const check = (tool, params, tabUrl) => plain(impl.checkCall(BLOCK, { tool, params, tier: "read", tabUrl }));
    for (const tool of ["get_cookies", "fetch_page_source", "browser_fetch_raw", "verify_artifact_counts"]) {
      assert.equal(check(tool, { url: "https://blocked.test/x" }, "https://ok.test/").blocked, true, tool);
      assert.equal(check(tool, { url: "https://ok.test/x" }, "https://blocked.test/"), null, tool);
    }
    assert.equal(check("get_cookies", {}, "https://blocked.test/").blocked, true, "the page's own cookies");
  });

  test(`${name}: reads are allowed everywhere, and no limits means no check`, () => {
    assert.equal(plain(impl.checkCall(BLOCK, { tool: "extract_text", params: {}, tier: "read", tabUrl: "https://blocked.test/" })), null);
    for (const none of [null, undefined, { allow: [], block: [] }]) {
      assert.equal(plain(impl.checkCall(none, { tool: "click", params: {}, tier: "write", tabUrl: "https://blocked.test/" })), null);
    }
  });

  test(`${name}: limits from another process are taken only in the right shape`, () => {
    assert.deepEqual(plain(impl.normalizeLimits({ allow: ["a.test", 5, ""], block: ["b.test"], x: 1 })), { allow: ["a.test"], block: ["b.test"] });
    for (const bad of [null, undefined, "x", [], 5]) assert.equal(plain(impl.normalizeLimits(bad)), null);
    assert.deepEqual(plain(impl.normalizeLimits({})), { allow: [], block: [] });
  });
}

test("the two copies are the same code", () => {
  const block = (file) => {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    const from = src.indexOf("const NO_CHECK_TOOLS");
    const to = src.indexOf("\n", src.lastIndexOf("return null;", src.indexOf(file.includes("server") ? "A comma-separated list" : "// ── Calls that reach a site")));
    return src.slice(from, to).replace(/^export /gm, "").replace(/^ +/gm, "");
  };
  assert.equal(block("../extension/background/action-gate.js"), block("../server/domain-policy.js"));
});

test("the list a person writes: spaces, case, wildcards, schemes, ports, international names", () => {
  const { domains, ignored } = server.parseDomainList(" Example.com, *.Sub.test ,https://site.test:8443/path, münchen.de,, .dot.test, * , not a host! ");
  assert.deepEqual(domains, ["example.com", "sub.test", "site.test", "xn--mnchen-3ya.de", "dot.test", "*"]);
  assert.deepEqual(ignored, ["not a host!"]);
  assert.ok(server.checkCall({ allow: [], block: ["*"] }, { tool: "click", params: {}, tier: "write", tabUrl: "https://any.test/" }));
  assert.equal(server.checkCall({ allow: ["*"], block: [] }, { tool: "click", params: {}, tier: "write", tabUrl: "https://any.test/" }), null);
});

test("an allowlist with no usable entry allows nothing instead of everything", () => {
  const typo = server.limitsFromText("exa mple.com", "");
  assert.deepEqual(typo.ignored, ["exa mple.com"]);
  assert.ok(server.checkCall(typo.limits, { tool: "click", params: {}, tier: "write", tabUrl: "https://any.test/" }));
  assert.ok(server.checkCall(typo.limits, { tool: "navigate", params: { url: "https://example.com" }, tier: "write" }));
  assert.equal(server.limitsActive(server.limitsFromText(" , ", undefined).limits), false, "an empty list is no list");
  assert.deepEqual(server.limitsFromText("ok.test", "bad.test").limits, { allow: ["ok.test"], block: ["bad.test"] });
});

test("limitTarget says what a call must be checked against", () => {
  for (const impl of [server, extension]) {
    assert.deepEqual(plain(impl.limitTarget("navigate", { url: "https://a.test" })), { kind: "url", url: "https://a.test" });
    assert.deepEqual(plain(impl.limitTarget("click", {})), { kind: "tab" });
    assert.deepEqual(plain(impl.limitTarget("batch_actions", {})), { kind: "steps" });
    assert.deepEqual(plain(impl.limitTarget("close_tab", {})), { kind: "none" });
  }
});
