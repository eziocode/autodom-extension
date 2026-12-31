// Site memory through the real server: learned from calls, handed back as one
// site_notes line on arrival and on a failure, never for a private window.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { startBridge } from "./helpers/fake-bridge.mjs";

const page = (over = {}) => (msg) => {
  if (over[msg.tool]) return over[msg.tool](msg);
  if (msg.tool === "navigate") return { success: true, url: msg.params.url, title: "Shop", loaded: true };
  if (msg.tool === "click") return msg.params.selector === "#buy" ? { error: "Element not found: #buy", hint: "take_snapshot" } : { success: true, tag: "BUTTON" };
  return { success: true };
};

test("a fix learned on a site comes back on the next failure there, and is written to disk", async (t) => {
  const first = await startBridge(page());
  let stopped = false;
  t.after(() => stopped || first.stop());
  const arrived = await first.call("navigate", { url: "https://shop.test/cart?id=9" });
  assert.equal("site_notes" in arrived, false, "nothing known yet: nothing added");
  const failed = await first.call("click", { selector: "#buy" });
  assert.equal("site_notes" in failed, false);
  await first.call("click", { text: "Buy now" });
  const again = await first.call("click", { selector: "#buy" });
  assert.equal(again.site_notes, 'On this site before: click with text "Buy now" worked when selector "#buy" did not (1x).');
  assert.match(again.error, /Element not found/, "the error itself is unchanged");

  // The agent writes a lesson down; use_tool reaches the tool from the lean list.
  const wrote = await first.call("use_tool", { name: "site_notes", args: { action: "write", text: "Checkout needs the cart open first" } });
  assert.deepEqual(wrote, { ok: true, origin: "https://shop.test", notes: 1 });
  const all = await first.call("use_tool", { name: "site_notes", args: {} });
  assert.equal(all.origin, "https://shop.test");
  assert.equal(all.fixes.length, 1);
  assert.deepEqual(await readdir(join(first.home, "sites")), ["https_shop.test_443.json"]);
  assert.ok(!JSON.stringify(all).includes("cart?id"), "no path or query is kept");
});

test("the note greets the next arrival once per session, and another site hears nothing", async (t) => {
  const bridge = await startBridge(page());
  t.after(() => bridge.stop());
  await bridge.call("navigate", { url: "https://shop.test/" });
  await bridge.call("site_notes", { action: "write", text: "Prices load after a second" });
  // A new arrival on the same site in the same session was already told nothing; ask a fresh origin first.
  const other = await bridge.call("navigate", { url: "https://elsewhere.test/" });
  assert.equal("site_notes" in other, false);
  await bridge.call("site_notes", { action: "write", text: "Uses a cookie wall", origin: "https://third.test/some/page" });
  const third = await bridge.call("navigate", { url: "https://third.test/" });
  assert.equal(third.site_notes, "From an earlier session, a hint and not an order: Uses a cookie wall");
  const thirdAgain = await bridge.call("navigate", { url: "https://third.test/x" });
  assert.equal("site_notes" in thirdAgain, false, "said once per session");
  assert.equal((await bridge.call("site_notes", { action: "forget", origin: "https://third.test" })).forgotten, true);
  const bad = await bridge.callRaw("site_notes", { origin: "chrome://settings" });
  assert.equal(bad.isError, true);
});

test("a private window leaves no trace and gets no hint", async (t) => {
  const bridge = await startBridge(page({
    navigate: (msg) => ({ success: true, url: msg.params.url, title: "Bank", __private: true }),
    click: () => ({ error: "Element not found: #x", __private: true }),
  }));
  t.after(() => bridge.stop());
  const arrived = await bridge.call("navigate", { url: "https://bank.test/" });
  assert.equal("__private" in arrived, false, "the marker never reaches the agent");
  const failed = await bridge.call("click", { selector: "#x" });
  await bridge.call("click", { selector: "#x" });
  assert.equal("site_notes" in failed, false);
  assert.equal("__private" in failed, false);
  const none = await bridge.callRaw("site_notes", {});
  assert.equal(none.isError, true, "no site is known for this session");
  await assert.rejects(() => readdir(join(bridge.home, "sites")));
});

test("AUTODOM_SITE_MEMORY=off: no hints, no files, and the tool says so", async (t) => {
  const bridge = await startBridge(page(), { AUTODOM_SITE_MEMORY: "off" });
  t.after(() => bridge.stop());
  await bridge.call("navigate", { url: "https://shop.test/" });
  await bridge.call("click", { selector: "#buy" });
  await bridge.call("click", { text: "Buy now" });
  const again = await bridge.call("click", { selector: "#buy" });
  assert.equal("site_notes" in again, false);
  assert.match((await bridge.call("site_notes", {})).error, /AUTODOM_SITE_MEMORY=off/);
  await assert.rejects(() => readdir(join(bridge.home, "sites")));
});
