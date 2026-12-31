// A test browser has AutoDOM's real extension id. With an unchanged build it would link to
// the bridge the machine really uses, so the drivers refuse one before anything starts.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as chrome from "./e2e/chrome.mjs";
import * as firefox from "./e2e/firefox.mjs";
import { assertTestCopy, copyForPort } from "./e2e/extension.mjs";
import { freePort } from "./e2e/mcp-client.mjs";

const source = fileURLToPath(new URL("../extension", import.meta.url));
const NONE = "/nonexistent/browser"; // starting it would be another error

test("no driver starts a browser with an extension that names a live port", async () => {
  for (const driver of [chrome, firefox]) {
    await assert.rejects(driver.launch({ extensionDir: source, addonId: "x", home: tmpdir(), helper: false, binary: NONE }), /not a copy for a test port/);
  }
});

test("a copy is made only for a port the system gave", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "copy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const port of [9876, 9877, 9878, 9879, 9880, undefined, "9876", 80]) assert.throws(() => copyForPort(source, join(dir, "no"), port), /not one the system gave/, String(port));
  const copy = copyForPort(source, join(dir, "yes"), await freePort());
  assertTestCopy(copy);
});
