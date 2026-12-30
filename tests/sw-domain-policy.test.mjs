// Domain limits in the real service worker: the page in the tab decides, for a
// plain call, a batch step and a workflow step.
import test from "node:test";
import assert from "node:assert/strict";
import { ready } from "./helpers/sw-harness.mjs";

const BLOCK = { allow: [], block: ["blocked.test"] };
const acted = (sw) => sw.calls.some((c) => /_pageWf(ObserveAct|RunAction|RunStep|ActOnRef)/.test(c.name));

const on = (url) => ready({ tab: { url }, local: { isolationEnabled: false } });

test("a click is refused on a blocked page and runs on another", async () => {
  const bad = await on("https://blocked.test/pay");
  const r = (await bad.tool("click", { selector: "#go" }, { domains: BLOCK, tier: "write" })).result;
  assert.equal(r.blocked, true);
  assert.equal(r.domain, "blocked.test");
  assert.match(r.error, /AUTODOM_BLOCKED_DOMAINS/);
  assert.equal(acted(bad), false, "nothing ran in the page");

  const ok = await on("https://ok.test/pay");
  const fine = (await ok.tool("click", { selector: "#go" }, { domains: BLOCK, tier: "write" })).result;
  assert.equal(fine.blocked, undefined, JSON.stringify(fine));
});

test("a confirmed call is still refused: approval does not lift an operator's limit", async () => {
  const sw = await on("https://blocked.test/");
  const r = (await sw.tool("click", { selector: "#go" }, { domains: BLOCK, tier: "write", confirmed: true })).result;
  assert.equal(r.blocked, true);
});

test("reads work on a blocked page, by the server's tier", async () => {
  const sw = await on("https://blocked.test/");
  for (const [tool, params] of [["get_page_info", {}], ["wait_for_element", { selector: "#a", timeout: 50 }]]) {
    const r = (await sw.tool(tool, params, { domains: BLOCK, tier: "read" })).result;
    assert.equal(r?.blocked, undefined, `${tool}: ${JSON.stringify(r)}`);
  }
});

test("batch steps are checked one by one", async () => {
  const sw = await on("https://blocked.test/");
  const r = (await sw.tool(
    "batch_actions",
    { actions: [{ tool: "wait_for_element", params: { selector: "#a", timeout: 50 } }, { tool: "click", params: { selector: "#go" } }] },
    { domains: BLOCK, tier: "destructive" },
  )).result;
  const click = r.results.find((s) => s.tool === "click");
  assert.equal(click.result.blocked, true, JSON.stringify(r));
  assert.equal(r.results[0].result.blocked, undefined, "a wait is a read");
});

test("workflow steps are checked one by one, navigation by its target", async () => {
  const wf = (steps) => ({ workflow: { id: "wf_t", name: "t", steps }, waitMs: 5000, diffs: false });
  const click = { action: "click", locator: { css: "#go", text: "Go" } };

  const page = await on("https://blocked.test/");
  const a = (await page.tool("workflow_run", wf([click]), { domains: BLOCK, tier: "destructive" })).result;
  assert.match(JSON.stringify(a), /AUTODOM_BLOCKED_DOMAINS/);
  assert.equal(acted(page), false, "the step did not run");

  const nav = await on("https://ok.test/");
  const b = (await nav.tool("workflow_run", wf([{ action: "navigate", url: "https://blocked.test/" }]), { domains: BLOCK, tier: "destructive" })).result;
  assert.match(JSON.stringify(b), /AUTODOM_BLOCKED_DOMAINS/);

  const free = await on("https://blocked.test/");
  const c = (await free.tool("workflow_run", wf([click]), {})).result;
  assert.doesNotMatch(JSON.stringify(c), /AUTODOM_BLOCKED_DOMAINS/, "no limits on the frame, no check");
});

test("the browser tells the bridge it can check pages", async () => {
  const sw = await on("https://ok.test/");
  const msg = JSON.parse(await sw.run("_keepaliveMsg()"));
  assert.ok(msg.features.includes("domains"));
});
