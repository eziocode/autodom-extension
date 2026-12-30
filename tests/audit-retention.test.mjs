import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AUDIT_RETENTION_DAYS_DEFAULT,
  auditRetentionDays,
  pruneAudit,
} from "../server/automation-store.js";

test("audit retention: 90 days by default; env overrides; 0 keeps forever; junk falls back", () => {
  assert.equal(AUDIT_RETENTION_DAYS_DEFAULT, 90);
  assert.equal(auditRetentionDays({}), 90);
  assert.equal(auditRetentionDays({ AUTODOM_AUDIT_RETENTION_DAYS: "30" }), 30);
  assert.equal(auditRetentionDays({ AUTODOM_AUDIT_RETENTION_DAYS: "0" }), 0);
  assert.equal(auditRetentionDays({ AUTODOM_AUDIT_RETENTION_DAYS: "-5" }), 90);
  assert.equal(auditRetentionDays({ AUTODOM_AUDIT_RETENTION_DAYS: "soon" }), 90);
});

test("pruneAudit removes only daily audit files older than the window", async () => {
  const home = await mkdtemp(join(tmpdir(), "autodom-audit-prune-"));
  try {
    const dir = join(home, "audit");
    await mkdir(dir, { recursive: true });
    const names = [
      "2026-09-05.jsonl", // 91 days before now: pruned
      "2026-09-06.jsonl", // exactly 90 days: kept
      "2026-12-05.jsonl", // today: kept
      "notes.txt", // not an audit file: kept
      "2020-01-01.jsonl.bak", // not an audit file: kept
    ];
    for (const n of names) await writeFile(join(dir, n), "{}\n");
    const now = Date.parse("2026-12-05T12:00:00Z");

    const removed = await pruneAudit({ days: 90, now }, home);
    assert.deepEqual(removed, ["2026-09-05.jsonl"]);
    assert.deepEqual((await readdir(dir)).sort(), names.slice(1).sort());

    assert.deepEqual(await pruneAudit({ days: 0, now }, home), []);
    assert.deepEqual((await readdir(dir)).sort(), names.slice(1).sort());
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("pruneAudit is a no-op when there is no audit folder", async () => {
  const home = await mkdtemp(join(tmpdir(), "autodom-audit-prune-"));
  try {
    assert.deepEqual(await pruneAudit({ days: 90 }, home), []);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
