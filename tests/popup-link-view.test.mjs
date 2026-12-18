import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(
  resolve(here, "../extension/popup/link-view.js"),
  "utf8",
);

function load() {
  const ctx = { Array, Object, String };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  return ctx.AutoDOMLinkView;
}

const plain = (x) => JSON.parse(JSON.stringify(x));

const FALLBACK = {
  dot: "red",
  word: "Problem",
  detail: "AutoDOM is not responding. Reload the extension.",
  button: null,
  showBrowsers: false,
  rows: [],
};

test("Ready shows a green dot and a disabled Active button", () => {
  const { linkView } = load();
  const view = linkView({
    link: { word: "Ready", detail: "", button: "active" },
    browsers: [{ label: "Chrome", state: "active" }],
  });
  assert.deepEqual(plain(view), {
    dot: "green",
    word: "Ready",
    detail: "",
    button: { label: "Active", disabled: true },
    showBrowsers: false,
    rows: [{ label: "Chrome", state: "active" }],
  });
});

test("In use is green", () => {
  const { linkView } = load();
  const view = linkView({
    link: { word: "In use", detail: "", button: "active" },
    browsers: [{ label: "Chrome", state: "active" }],
  });
  assert.equal(view.dot, "green");
});

test("Standby is grey and offers the switch", () => {
  const { linkView } = load();
  const view = linkView({
    link: { word: "Standby", detail: "Chrome is active", button: "use" },
    browsers: [
      { label: "Chrome", state: "active" },
      { label: "Ulaa", state: "standby" },
    ],
  });
  assert.equal(view.dot, "grey");
  assert.equal(view.detail, "Chrome is active");
  assert.deepEqual(plain(view.button), {
    label: "Use this browser",
    disabled: false,
  });
  assert.equal(view.showBrowsers, true);
  assert.equal(view.rows.length, 2);
});

test("Set up AutoDOM is amber with no button", () => {
  const { linkView } = load();
  const view = linkView({
    link: { word: "Set up AutoDOM", detail: "", button: null },
    browsers: [],
  });
  assert.equal(view.dot, "amber");
  assert.equal(view.button, null);
});

test("Problem is red and keeps its detail", () => {
  const { linkView } = load();
  const view = linkView({
    link: { word: "Problem", detail: "x", button: null },
    browsers: [],
  });
  assert.equal(view.dot, "red");
  assert.equal(view.detail, "x");
});

test("a missing or unknown status is a Problem", () => {
  const { linkView } = load();
  assert.deepEqual(plain(linkView({})), FALLBACK);
  assert.deepEqual(
    plain(linkView({ link: { word: "Nope", detail: "", button: null } })),
    FALLBACK,
  );
});
