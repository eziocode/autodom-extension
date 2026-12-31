import assert from "node:assert/strict";
import { test } from "node:test";
import { compareRuns, isUnstable, runWithSecondTry } from "./e2e/results.mjs";

const row = (name, status, more = {}) => ({ tool: "click", case: name, group: "core", status, ms: 1, detail: "", ...more });

test("compare: an earlier case that did not run is worse", () => {
  const { worse, lines } = compareRuns([row("a", "pass"), row("b", "pass")], [row("a", "pass")]);
  assert.equal(worse, 1);
  assert.deepEqual(lines, ["WORSE: click | b: pass → did not run"]);
});

test("compare: an earlier case outside the selection is not missed", () => {
  const before = [row("a", "pass"), row("b", "pass", { group: "tabs" })];
  assert.equal(compareRuns(before, [row("a", "pass")], (r) => r.group === "core").worse, 0);
});

test("compare: every step down is worse, every step up is only a change", () => {
  const compare = (was, now) => compareRuns([row("a", was)], [row("a", now)]);
  for (const [was, now] of [["pass", "limitation"], ["pass", "fail"], ["limitation", "fail"]]) assert.equal(compare(was, now).worse, 1, `${was} → ${now}`);
  for (const [was, now] of [["fail", "pass"], ["fail", "limitation"], ["limitation", "pass"]]) {
    assert.equal(compare(was, now).worse, 0, `${was} → ${now}`);
    assert.equal(compare(was, now).lines.length, 1);
  }
  assert.deepEqual(compare("fail", "fail"), { worse: 0, lines: [] });
});

test("compare: a new case is worse only when it fails", () => {
  assert.equal(compareRuns([], [row("a", "fail")]).worse, 1);
  assert.equal(compareRuns([], [row("a", "pass")]).worse, 0);
});

const attempts = (...rows) => {
  const attempt = async () => {
    attempt.calls++;
    return rows.shift();
  };
  attempt.calls = 0;
  return attempt;
};

test("second try: a case that hangs once and then passes is an unstable failure", async () => {
  const result = await runWithSecondTry(attempts(row("a", "fail", { hung: true, detail: "no answer" }), row("a", "pass")));
  assert.equal(result.status, "fail");
  assert.ok(isUnstable(result));
  assert.match(result.detail, /passed on the second try; the first: no answer/);
  assert.ok(!("hung" in result));
  assert.equal(compareRuns([row("a", "pass")], [result]).worse, 1);
});

test("second try: a case that hangs twice is a plain failure with both reasons", async () => {
  const result = await runWithSecondTry(attempts(row("a", "fail", { hung: true, detail: "one" }), row("a", "fail", { hung: true, detail: "two" })));
  assert.equal(result.status, "fail");
  assert.ok(!isUnstable(result));
  assert.match(result.detail, /one.*two/);
});

test("second try: only for a hang, and not for a case known to fail", async () => {
  const plain = attempts(row("a", "fail"));
  await runWithSecondTry(plain);
  assert.equal(plain.calls, 1);
  const known = attempts(row("a", "fail", { hung: true }));
  assert.equal((await runWithSecondTry(known, { failedBefore: true })).status, "fail");
  assert.equal(known.calls, 1);
});
