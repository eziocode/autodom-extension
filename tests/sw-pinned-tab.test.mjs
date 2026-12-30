// What the worker says about the tab a client works in: where it is now, and where it was
// when it was closed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ready } from "./helpers/sw-harness.mjs";

const goTo = (sw, tabId, url, title) => {
  sw.tabs.set(tabId, { ...sw.tabs.get(tabId), url, title });
  const tab = { ...sw.tabs.get(tabId) };
  sw.chrome.tabs.onUpdated.fire(tabId, { status: "loading", url }, tab);
  sw.chrome.tabs.onUpdated.fire(tabId, { title }, tab);
};

test("get_pinned_tab gives the address and title the tab has now", async () => {
  const sw = await ready({});
  goTo(sw, 1, "https://crm.test/deal/9", "Deal");
  const { result } = await sw.tool("__get_pinned_tab", {});
  assert.deepEqual([result.pinned, result.tabId, result.url, result.title], [true, 1, "https://crm.test/deal/9", "Deal"]);
});

test("another tab's navigation changes nothing", async () => {
  const sw = await ready({});
  sw.tabs.set(2, { id: 2, windowId: 1, url: "https://other.test/", title: "Other" });
  goTo(sw, 2, "https://other.test/two", "Two");
  assert.equal((await sw.tool("__get_pinned_tab", {})).result.url, "https://crm.test/lead/7");
});

test("once the tab is closed: the last address it had, also in the error of the next call", async () => {
  const sw = await ready({});
  goTo(sw, 1, "https://crm.test/deal/9", "Deal");
  sw.tabs.delete(1);
  sw.chrome.tabs.onRemoved.fire(1, {});
  const { result } = await sw.tool("__get_pinned_tab", {});
  assert.deepEqual([result.pinned, result.gone, result.url, result.title], [false, true, "https://crm.test/deal/9", "Deal"]);
  const next = await sw.tool("click", { selector: "#a" });
  assert.match(JSON.stringify(next.result), /https:\/\/crm\.test\/deal\/9/);
});
