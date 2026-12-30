// `snapshot` on an action tool: the interactive snapshot that follows the
// action comes back on the action's own result (one extension round trip),
// and an extension that does not know snapshotAfter is still asked for it.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { startBridge } from "./helpers/fake-bridge.mjs";

const SNAP = { mode: "interactive", url: "https://crm.test/lead/7", snapshot: 'Page: Lead — https://crm.test/lead/7\n@e1 button "Save"\n(1 interactive elements.)' };

test("snapshot:'full' is one extension call when the extension returns the snapshot with the action", async (t) => {
  const seen = [];
  const bridge = await startBridge((msg) => {
    seen.push([msg.tool, msg.params]);
    return msg.tool === "click" ? { success: true, tag: "BUTTON", __snapshot: SNAP } : SNAP;
  });
  t.after(() => bridge.stop());
  const out = await bridge.call("click", { selector: "#save", snapshot: "full" });
  const text = typeof out === "string" ? out : JSON.stringify(out);
  assert.deepEqual(seen.map(([tool]) => tool), ["click"], "no separate take_snapshot");
  assert.equal(seen[0][1].snapshotAfter, true);
  assert.equal("snapshot" in seen[0][1], false, "the server's own parameter is not forwarded");
  assert.match(text, /--- snapshot ---\n/);
  assert.match(text, /@e1 button "Save"/);
  assert.doesNotMatch(text, /__snapshot/, "the carrier key never reaches the agent");
});

test("an extension that ignores snapshotAfter is asked for the snapshot separately", async (t) => {
  const seen = [];
  const bridge = await startBridge((msg) => {
    seen.push(msg.tool);
    return msg.tool === "click" ? { success: true, tag: "BUTTON" } : SNAP;
  });
  t.after(() => bridge.stop());
  const out = await bridge.call("click", { selector: "#save", snapshot: "full" });
  assert.deepEqual(seen, ["click", "take_snapshot"]);
  assert.match(typeof out === "string" ? out : JSON.stringify(out), /@e1 button "Save"/);
});

test("without `snapshot` nothing is asked for", async (t) => {
  const seen = [];
  const bridge = await startBridge((msg) => {
    seen.push([msg.tool, msg.params]);
    return { success: true, tag: "BUTTON" };
  });
  t.after(() => bridge.stop());
  await bridge.call("click", { selector: "#save" });
  assert.equal(seen.length, 1);
  assert.equal("snapshotAfter" in seen[0][1], false);
});

test("diff baselines are per tab: two tabs on one URL do not diff against each other", async (t) => {
  let tabId = 1;
  const bridge = await startBridge(() => ({ ...SNAP, tabId }));
  t.after(() => bridge.stop());
  const text = async () => {
    const out = await bridge.call("take_snapshot", { mode: "diff" });
    return typeof out === "string" ? out : JSON.stringify(out);
  };
  assert.doesNotMatch(await text(), /snapshot diff:/, "first snapshot of tab 1 is whole");
  tabId = 2;
  assert.doesNotMatch(await text(), /snapshot diff:/, "tab 2 has no baseline yet, although the URL is the same");
  tabId = 1;
  assert.match(await text(), /snapshot diff: 0 added, 0 changed, 0 removed, 1 unchanged/);
});
