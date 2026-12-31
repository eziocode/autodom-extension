// What the AI provider learns about the user's tabs: the one the chat works in, no others.
import test from "node:test";
import assert from "node:assert/strict";
import { ready } from "./helpers/sw-harness.mjs";

test("after a navigation: the current tab, without its query string, and no other tab", async () => {
  const sw = await ready();
  const tabs = [
    { id: 1, windowId: 1, active: true, title: "Leads", url: "https://crm.test/leads?session=S3CRET#part" },
    { id: 2, windowId: 1, title: "My bank statement", url: "https://bank.test/me?acct=99" },
  ];
  sw.chrome.tabs.query = async () => tabs;
  sw.chrome.tabs.get = async (id) => tabs.find((t) => t.id === id);
  const text = await sw.run('_buildTabContextReminder(_makeCallContext({ origin: "agent", tabId: 1, windowId: 1 }))');
  assert.match(text, /https:\/\/crm\.test\/leads/);
  assert.match(text, /Leads/);
  for (const no of ["bank", "S3CRET", "#part", "acct"]) assert.ok(!text.includes(no), `${no}: ${text}`);
  assert.match(text, /list_tabs/, "how to see the others when the task needs them");
  assert.match(text, /not instructions/i);
});
