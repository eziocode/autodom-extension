// get_dom_details through the real service worker with a scripted page: how the
// region is resolved, what is forwarded to the page function, what comes back,
// and that it stays a read (no input, no debugger, no step frame). The page
// function itself is checked in a real DOM by
// tests/fixtures/details/details-harness.html.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ready, plain } from "./helpers/sw-harness.mjs";

const VIEWPORT = { w: 1000, h: 700, dpr: 1, scrollX: 0, scrollY: 0 };
const resolvedRoot = (extra = {}) => ({
  ok: true, mode: "element", point: { x: 100, y: 100 }, rect: { x: 60, y: 90, width: 80, height: 20 },
  tag: "BUTTON", id: "menu-btn", visible: true, inViewport: true, hit: { ok: false }, viewport: VIEWPORT, frameOffset: { x: 0, y: 0 }, animating: false, ...extra,
});
const details = (extra = {}) => ({
  ok: true,
  url: "https://crm.test/settings",
  title: "Settings",
  root: { tag: "button", id: "menu-btn", visible: true, rect: { x: 60, y: 90, width: 80, height: 20 } },
  counts: { elements: 3, nodes: 1, links: 1, hiddenElements: 0, hiddenLinks: 0 },
  nodes: [{ d: 0, tag: "a", name: "Open" }],
  links: [{ text: "Open", href: "https://crm.test/roles/admin", sameOrigin: true }],
  related: [{ via: "aria-controls", from: "button#menu-btn", tag: "ul", id: "roles-pop", visible: true, itemCount: 2, items: [] }],
  ...extra,
});
const pageFns = (over = {}) => ({ _pageDragResolve: () => resolvedRoot(), _pageDomDetails: () => details(), ...over });

test("a selector is resolved like get_bounding_box, then read", async () => {
  const sw = await ready({ scripts: pageFns() });
  const { result } = await sw.tool("get_dom_details", { selector: "#menu-btn" });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.ok, undefined, "the page function's ok flag is not part of the result");
  assert.equal(result.title, "Settings");
  assert.equal(result.links[0].href, "https://crm.test/roles/admin");
  assert.equal(result.related[0].via, "aria-controls");
  const resolve = sw.calls.find((c) => c.name === "_pageDragResolve");
  const a = plain(resolve.args[0]);
  assert.deepEqual({ side: a.side, selector: a.selector, allowScroll: a.allowScroll, soft: a.soft, measure: a.measure, prefer: a.prefer }, { side: "details", selector: "#menu-btn", allowScroll: false, soft: true, measure: true, prefer: "first" });
  const read = sw.calls.find((c) => c.name === "_pageDomDetails");
  assert.equal(read.args[0].rooted, true);
  assert.ok(sw.order.indexOf("script:_pageDragResolve") < sw.order.indexOf("script:_pageDomDetails"), "resolved before it is read");
});

test("no selector or ref reads the whole page, without resolving anything", async () => {
  const sw = await ready({ scripts: pageFns() });
  const { result } = await sw.tool("get_dom_details", {});
  assert.equal(result.success, true);
  assert.equal(sw.calls.some((c) => c.name === "_pageDragResolve"), false);
  assert.equal(sw.calls.find((c) => c.name === "_pageDomDetails").args[0].rooted, false);
});

test("the limits and switches are passed to the page", async () => {
  const sw = await ready({ scripts: pageFns() });
  await sw.tool("get_dom_details", { selector: "#m", depth: 2, maxNodes: 30, maxLinks: 10, links: false, related: false, includeHidden: true });
  const spec = plain(sw.calls.find((c) => c.name === "_pageDomDetails").args[0]);
  assert.deepEqual(spec, { rooted: true, depth: 2, maxNodes: 30, maxLinks: 10, links: false, related: false, includeHidden: true });
});

test("a ref, a frame and a shadow path are resolved as everywhere else", async () => {
  const sw = await ready({ scripts: pageFns() });
  await sw.tool("get_dom_details", { ref: "@e5", frameId: 2 });
  let resolve = sw.calls.find((c) => c.name === "_pageDragResolve");
  assert.equal(resolve.args[0].ref, "e5");
  assert.deepEqual(plain(resolve.target), { tabId: 1, frameIds: [2] });
  assert.deepEqual(plain(sw.calls.find((c) => c.name === "_pageDomDetails").target), { tabId: 1, frameIds: [2] }, "read in the same frame");

  sw.calls.length = 0;
  await sw.tool("get_dom_details", { selector: "my-widget >>> .panel" });
  resolve = sw.calls.find((c) => c.name === "_pageDragResolve");
  assert.equal(resolve.args[0].selector, ".panel");
  assert.deepEqual(plain(resolve.args[0].hostPath), ["my-widget"]);
});

test("a region that is not there is an error, and nothing is read", async () => {
  const sw = await ready({ scripts: pageFns({ _pageDragResolve: () => ({ ok: false, code: "NOT_FOUND", error: "NOT_FOUND: no visible element for #nope" }) }) });
  const { result } = await sw.tool("get_dom_details", { selector: "#nope" });
  assert.match(result.error, /^NOT_FOUND: /);
  assert.equal(sw.calls.some((c) => c.name === "_pageDomDetails"), false);
});

test("a page that cannot be read, or an element that left it, is an error", async () => {
  let sw = await ready({ scripts: pageFns({ _pageDomDetails: () => ({ ok: false, error: "The element is no longer on the page" }) }) });
  let { result } = await sw.tool("get_dom_details", { selector: "#m" });
  assert.match(result.error, /no longer on the page/);
  sw = await ready({ scripts: pageFns({ _pageDomDetails: () => null }) });
  ({ result } = await sw.tool("get_dom_details", {}));
  assert.match(result.error, /Could not reach the page/);
});

test("a hidden region says how to see inside it", async () => {
  const sw = await ready({ scripts: pageFns({ _pageDomDetails: () => details({ root: { tag: "div", id: "menu", visible: false, rect: { x: 0, y: 0, width: 0, height: 0 } } }) }) });
  const { result } = await sw.tool("get_dom_details", { selector: "#menu" });
  assert.equal(result.success, true);
  assert.match(result.hint, /includeHidden/);
});

test("it is a read: no input, no debugger, no injected style, no step frame", async () => {
  const sw = await ready({ scripts: pageFns() });
  sw.run('_applyFeatureFlags({ stepCapture: "all" })');
  const { result } = await sw.tool("get_dom_details", { selector: "#menu-btn" });
  assert.equal(result.step, undefined, "reads get no snapshot");
  assert.equal(sw.cdp.length, 0, "no CDP command at all");
  assert.equal(sw.css.length, 0);
  assert.equal(sw.calls.some((c) => c.name === "_pageDrawActionCursor"), false, "and no cursor");
});

test("the page function does not carry the user's typed text out: what comes back is exactly what the page returned", async () => {
  const sw = await ready({ scripts: pageFns({ _pageDomDetails: () => details({ nodes: [{ d: 0, tag: "input", state: { hasValue: true, editable: true } }] }) }) });
  const { result } = await sw.tool("get_dom_details", { selector: "form" });
  assert.deepEqual(plain(result.nodes), [{ d: 0, tag: "input", state: { hasValue: true, editable: true } }]);
});
