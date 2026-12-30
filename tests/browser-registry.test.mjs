// tests/browser-registry.test.mjs
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrowserRegistry, loadChosen, saveChosenTo, loadState, saveStateTo, TAKEOVER_GRACE_MS } from "../server/browser-registry.js";

function make(opts = {}) {
  let t = 1000; const saved = []; let changes = 0;
  const r = createBrowserRegistry({ now: () => t, saveChosen: (id) => saved.push(id), onChange: () => changes++, ...opts });
  return { r, saved, changes: () => changes, advance: (ms) => { t += ms; r.tick(); } };
}

test("one browser linked is active", () => {
  const { r } = make(); r.link("A", { label: "Chrome" });
  assert.equal(r.active(), "A");
  assert.deepEqual(r.list(), [{ instanceId: "A", label: "Chrome", state: "active", hasWindow: true }]);
});
test("a second browser stays standby", () => {
  const { r } = make(); r.link("A", {}); r.link("B", {});
  assert.equal(r.active(), "A");
  assert.equal(r.list().find((b) => b.instanceId === "B").state, "standby");
});
test("choose switches at once and is remembered", () => {
  const { r, saved } = make(); r.link("A", {}); r.link("B", {});
  assert.equal(r.choose("B"), true);
  assert.equal(r.active(), "B"); assert.equal(r.chosen(), "B"); assert.deepEqual(saved, ["B"]);
  assert.equal(r.choose("Z"), false);
});
test("active closing hands over only after the grace period", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {});
  r.unlink("A"); advance(TAKEOVER_GRACE_MS - 1); assert.equal(r.active(), "A");
  advance(1); assert.equal(r.active(), "B");
});
test("active coming back within grace changes nothing", () => {
  const { r, advance, changes } = make(); r.link("A", {}); r.link("B", {});
  const before = changes(); r.unlink("A"); advance(1000); r.link("A", {}); advance(TAKEOVER_GRACE_MS);
  assert.equal(r.active(), "A"); assert.equal(r.list().length, 2);
  assert.equal(changes(), before);       // an unlinked browser stays listed, unchanged, until it is gone
});
test("no window left counts as closed", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {});
  r.setHasWindow("A", false); advance(TAKEOVER_GRACE_MS); assert.equal(r.active(), "B");
});
test("with three browsers the most recently active takes over", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {}); r.link("C", {});
  r.choose("C"); r.choose("A");          // C was active before A
  r.unlink("A"); advance(TAKEOVER_GRACE_MS);
  assert.equal(r.active(), "C");
});
test("the chosen browser becomes active again when it comes back", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {}); r.choose("B");
  r.unlink("B"); advance(TAKEOVER_GRACE_MS); assert.equal(r.active(), "A");
  r.link("B", {}); assert.equal(r.active(), "B");
});
test("without a chosen browser a returning browser does not switch", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {});
  r.unlink("A"); advance(TAKEOVER_GRACE_MS); r.link("A", {});
  assert.equal(r.active(), "B");
});
test("a saved choice that never links is ignored", () => {
  const { r, advance } = make({ chosen: "GONE" }); r.link("A", {});
  advance(TAKEOVER_GRACE_MS);            // after the post-restart wait
  assert.equal(r.active(), "A");
});
test("linking the same browser twice keeps one entry", () => {
  const { r } = make(); r.link("A", { label: "Chrome" }); r.link("A", { label: "Chrome" });
  assert.equal(r.list().length, 1); assert.equal(r.active(), "A");
});
test("equal labels are numbered, missing label is Browser", () => {
  const { r } = make(); r.link("A", { label: "Chrome" }); r.link("B", { label: "Chrome" }); r.link("C", {});
  assert.deepEqual(r.list().map((b) => b.label), ["Chrome", "Chrome 2", "Browser"]);
});
test("work stays on its browser after a switch", () => {
  const { r } = make(); r.link("A", {}); r.link("B", {});
  assert.deepEqual(r.bind("c1"), { instanceId: "A", closed: false });
  r.choose("B");
  assert.deepEqual(r.bind("c1"), { instanceId: "A", closed: false });
  assert.deepEqual(r.bind("c2"), { instanceId: "B", closed: false });
  assert.deepEqual(r.clientsOn("A"), ["c1"]);
});
test("release moves a client to the active browser", () => {
  const { r } = make(); r.link("A", {}); r.link("B", {}); r.bind("c1"); r.choose("B");
  r.release("c1"); assert.equal(r.boundTo("c1"), null);
  assert.deepEqual(r.bind("c1"), { instanceId: "B", closed: false });
});
test("a closed browser is reported once, then the client moves", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {}); r.bind("c1");
  r.unlink("A"); advance(TAKEOVER_GRACE_MS);
  assert.deepEqual(r.bind("c1"), { instanceId: null, closed: true });
  assert.deepEqual(r.bind("c1"), { instanceId: "B", closed: false });
});
test("a standby browser that closes is reported once to its clients", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {}); r.bind("c1"); r.choose("B");
  r.unlink("A"); advance(TAKEOVER_GRACE_MS);
  assert.equal(r.active(), "B");
  assert.deepEqual(r.bind("c1"), { instanceId: null, closed: true });
  assert.deepEqual(r.bind("c1"), { instanceId: "B", closed: false });
});
test("a lone browser with no window stays active and keeps its clients", () => {
  const { r, advance } = make(); r.link("A", {}); r.bind("c1");
  r.setHasWindow("A", false); advance(TAKEOVER_GRACE_MS * 3);
  assert.equal(r.active(), "A");
  assert.deepEqual(r.bind("c1"), { instanceId: "A", closed: false });
});
test("no browser linked", () => {
  const { r } = make(); assert.equal(r.active(), null);
  assert.deepEqual(r.bind("c1"), { instanceId: null, closed: false });
});
test("loadChosen and saveChosenTo", () => {
  const dir = mkdtempSync(join(tmpdir(), "autodom-reg-")); const f = join(dir, "active-browser.json");
  assert.equal(loadChosen(f), null);
  saveChosenTo(f, "B"); assert.deepEqual(JSON.parse(readFileSync(f, "utf8")), { instanceId: "B" });
  assert.equal(loadChosen(f), "B");
  writeFileSync(f, "{not json"); assert.equal(loadChosen(f), null);
  saveChosenTo(join(dir, "missing-dir", "x.json"), "B"); // must not throw
});
test("onChange fires when the active browser or the list changes", () => {
  const { r, advance, changes } = make();
  r.link("A", {}); assert.equal(changes(), 1);
  r.link("B", {}); assert.equal(changes(), 2);
  r.choose("B"); assert.equal(changes(), 3);
  r.unlink("B"); assert.equal(changes(), 3);   // an unlinked browser stays listed, unchanged
  advance(TAKEOVER_GRACE_MS); assert.equal(r.active(), "A");
  assert.equal(changes(), 4);                  // takeover to A, B leaves the list
});
test("rename keeps the active role and the clients", () => {
  const { r } = make(); r.link("legacy", {}); r.bind("c1");
  assert.equal(r.rename("legacy", "A"), true);
  assert.equal(r.active(), "A");
  assert.equal(r.list().length, 1); assert.equal(r.list()[0].instanceId, "A");
  assert.deepEqual(r.bind("c1"), { instanceId: "A", closed: false });
  assert.deepEqual(r.clientsOn("A"), ["c1"]);
});
test("rename refuses an unknown source, an existing target, or the same id", () => {
  const { r } = make(); r.link("A", {}); r.link("B", {});
  const before = r.list();
  assert.equal(r.rename("Z", "C"), false);
  assert.equal(r.rename("A", "B"), false);
  assert.equal(r.rename("A", "A"), false);
  assert.deepEqual(r.list(), before);
});
test("rename does not rewrite the remembered choice", () => {
  const { r } = make(); r.link("legacy", {}); r.choose("legacy");
  r.rename("legacy", "A");
  assert.equal(r.chosen(), "legacy"); assert.equal(r.active(), "A");
});
test("bindTo pins a client to a named browser", () => {
  const { r } = make(); r.link("A", {}); r.link("B", {});
  assert.equal(r.active(), "A");
  assert.equal(r.bindTo("c1", "B"), true);
  assert.deepEqual(r.bind("c1"), { instanceId: "B", closed: false });
});
test("bindTo refuses an unknown browser", () => {
  const { r } = make(); r.link("A", {}); r.link("B", {});
  assert.equal(r.bindTo("c1", "Z"), false);
  assert.deepEqual(r.bind("c1"), { instanceId: "A", closed: false });
});
test("bindTo binds a linked browser that has no window", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {});
  r.setHasWindow("B", false); advance(TAKEOVER_GRACE_MS);
  assert.equal(r.bindTo("c1", "B"), true);
  assert.deepEqual(r.bind("c1"), { instanceId: "B", closed: false });
});
test("onClients fires when a browser's clients change", () => {
  const calls = [];
  const { r } = make({ onClients: (id) => calls.push(id) }); r.link("A", {});
  r.bind("c1"); assert.deepEqual(calls, ["A"]);
  r.bind("c1"); assert.deepEqual(calls, ["A"]);
  r.release("c1"); assert.deepEqual(calls, ["A", "A"]);
});
test("an idle binding lapses", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {});
  assert.deepEqual(r.bind("c1"), { instanceId: "A", closed: false });
  r.choose("B");
  advance(300000);
  assert.equal(r.boundTo("c1"), null);
  assert.deepEqual(r.bind("c1"), { instanceId: "B", closed: false });
});
test("a busy client is not expired", () => {
  const { r, advance } = make({ isBusy: () => true }); r.link("A", {}); r.link("B", {});
  r.bind("c1"); r.choose("B");
  advance(300000);
  assert.deepEqual(r.bind("c1"), { instanceId: "A", closed: false });
});
test("after a restart the remembered browser is waited for", () => {
  const { r } = make({ lastActive: "A" });
  r.link("B", {}); assert.equal(r.active(), null);
  r.link("A", {}); assert.equal(r.active(), "A");
});
test("the wait ends after the grace period", () => {
  const { r, advance } = make({ lastActive: "A" });
  r.link("B", {}); advance(TAKEOVER_GRACE_MS);
  assert.equal(r.active(), "B");
});
test("the state file keeps the choice and the last active browser", () => {
  const dir = mkdtempSync(join(tmpdir(), "autodom-reg-")); const f = join(dir, "active-browser.json");
  assert.deepEqual(loadState(f), { chosen: null, lastActive: null });
  saveStateTo(f, { chosen: "B", lastActive: "A" });
  assert.deepEqual(JSON.parse(readFileSync(f, "utf8")), { instanceId: "B", lastActive: "A" });
  assert.deepEqual(loadState(f), { chosen: "B", lastActive: "A" });
  assert.equal(loadChosen(f), "B");
  saveStateTo(f, { chosen: null, lastActive: "A" });
  assert.deepEqual(loadState(f), { chosen: null, lastActive: "A" });
  saveChosenTo(f, "C");                  // the old format
  assert.equal(loadChosen(f), "C");
  assert.deepEqual(loadState(f), { chosen: "C", lastActive: null });
  saveStateTo(join(dir, "missing-dir", "x.json"), { chosen: "B", lastActive: null }); // must not throw
});
test("saveActive is told each new active browser", () => {
  const saved = [];
  const { r, advance } = make({ saveActive: (id) => saved.push(id) });
  r.link("A", {}); r.link("B", {}); r.choose("B");
  r.unlink("B"); advance(TAKEOVER_GRACE_MS); r.unlink("A"); advance(TAKEOVER_GRACE_MS);
  assert.deepEqual(saved, ["A", "B", "A"]);
});
test("a browser that comes back takes its clients back", () => {
  const { r, advance } = make(); r.link("A", {}); r.bind("c1");
  r.unlink("A"); advance(TAKEOVER_GRACE_MS);
  r.link("A", {});
  assert.deepEqual(r.bind("c1"), { instanceId: "A", closed: false });
});
