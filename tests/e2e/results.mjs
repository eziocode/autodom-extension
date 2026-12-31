// What a run's rows mean: the second try of a hung case, and the comparison
// with an earlier run. No browser here, so tests/e2e-results.test.mjs can check it.

export const keyOf = (row) => `${row.tool} | ${row.case}`;

const UNSTABLE = "unstable, passed on the second try";
export const isUnstable = (row) => row.detail.startsWith(UNSTABLE);

// `attempt()` runs the case once and resolves to its row, with `hung: true` when
// a call timed out or the browser went away. A hung case runs again in a new
// session, to tell "always" from "sometimes"; it stays a failure either way.
export async function runWithSecondTry(attempt, { failedBefore = false } = {}) {
  const { hung, ...first } = await attempt();
  if (!hung || failedBefore) return first;
  const { hung: _, ...second } = await attempt();
  const detail =
    second.status === "fail"
      ? `failed twice; the first: ${first.detail}; the second: ${second.detail}`
      : `${UNSTABLE}; the first: ${first.detail}`;
  return { ...first, status: "fail", detail };
}

const RANK = { pass: 2, limitation: 1, fail: 0 };

// `isSelected(row)` says whether this run was meant to include an earlier row.
export function compareRuns(before, rows, isSelected = () => true) {
  const lines = [];
  let worse = 0;
  const note = (isWorse, key, was, now) => {
    worse += isWorse;
    lines.push(`${isWorse ? "WORSE" : "changed"}: ${key}: ${was} → ${now}`);
  };
  const earlier = new Map(before.map((row) => [keyOf(row), row.status]));
  const now = new Map(rows.map((row) => [keyOf(row), row.status]));
  for (const row of before) {
    if (isSelected(row) && !now.has(keyOf(row))) note(true, keyOf(row), row.status, "did not run");
  }
  for (const [key, status] of now) {
    const was = earlier.get(key);
    if (was === undefined) note(status === "fail", key, "not there", status);
    else if (was !== status) note(RANK[status] < RANK[was], key, was, status);
  }
  return { worse, lines };
}
