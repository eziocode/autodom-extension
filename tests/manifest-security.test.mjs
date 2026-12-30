// No website may put one of AutoDOM's own pages in a frame: it could lay its own
// content over a button and have the user click it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../extension/${p}`, import.meta.url), "utf8");
const manifest = JSON.parse(read("manifest.json"));

test("nothing of the extension is reachable from a web page", () => {
  assert.equal(manifest.web_accessible_resources, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  // What runs in a page must not need such a file either.
  for (const file of ["content/session-border.js", "content/run-indicator.js", "common/webext-api.js"]) {
    assert.doesNotMatch(read(file), /getURL\(/, file);
  }
});

test("the extension's pages: own scripts only, framed by the extension only", () => {
  const csp = Object.fromEntries(
    manifest.content_security_policy.extension_pages
      .split(";")
      .map((d) => d.trim().split(/\s+/))
      .map(([name, ...sources]) => [name, sources.join(" ")]),
  );
  assert.equal(csp["script-src"], "'self'");
  assert.equal(csp["object-src"], "'none'");
  assert.equal(csp["base-uri"], "'none'");
  assert.equal(csp["form-action"], "'none'");
  assert.equal(csp["frame-src"], "'self'", "the side panel shows the settings page");
  assert.equal(csp["frame-ancestors"], "'self'");
});

test("no page of the extension has inline scripts, which the policy would block", () => {
  for (const page of ["popup/popup.html", "sidepanel/index.html", "offscreen.html"]) {
    const html = read(page);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, page);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, page);
    assert.doesNotMatch(html, /<(?:script|link|iframe)[^>]+(?:src|href)="https?:/i, page);
  }
});
