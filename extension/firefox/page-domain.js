/**
 * AutoDOM — protocol commands about the page itself, for Firefox (cdp-shim.js):
 * pictures of a tab, and files for a file input.
 */

(function () {
  "use strict";

  const { registerDomain, refusal } = AutoDOMFirefoxCdp;

  // Runs in the page, in the extension's own world.
  function _pageGeometry() {
    return [innerWidth, innerHeight, devicePixelRatio, scrollX, scrollY];
  }

  // Runs in the page, in the extension's own world. What the file input is and,
  // with `files` ([{ name, type, base64 }]), hands it those files.
  function _pageFileInput({ ref, selector }, files) {
    let input = null;
    if (ref) input = document.querySelector(`[data-autodom-ref="${ref}"]`);
    else {
      try {
        input = document.querySelector(selector);
      } catch (_) {}
      input ||= document.querySelector(`[__bmcp_uid=${JSON.stringify(selector)}]`);
    }
    if (!input) return { kind: null };
    const kind = input.tagName !== "INPUT" || input.type !== "file" ? "no" : input.multiple ? "multiple" : "single";
    if (!files) return { kind };
    // Asked for again, so it may no longer be the input the tool checked.
    if (kind === "no" || (kind === "single" && files.length > 1)) return { kind, set: 0 };
    const picked = new DataTransfer();
    for (const { name, type, base64 } of files) picked.items.add(new File([Uint8Array.fromBase64(base64)], name, { type }));
    input.files = picked.files;
    for (const type of ["input", "change"]) input.dispatchEvent(new Event(type, { bubbles: true, composed: type === "input" }));
    return { kind, set: input.files.length };
  }

  async function inPage(tabId, func, args = []) {
    const [frame] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func, args });
    if (frame?.error) throw new Error(frame.error.message || String(frame.error));
    return frame?.result;
  }

  // ─── Pictures ───────────────────────────────────────────────

  const WEBP_MAX_SIDE = 16383; // the format's own limit

  // tabs.captureTab makes only PNG and JPEG.
  async function toWebp(pngUrl, quality) {
    const bitmap = await createImageBitmap(await (await fetch(pngUrl)).blob());
    const { width, height } = bitmap;
    if (Math.max(width, height) > WEBP_MAX_SIDE) {
      bitmap.close();
      throw new Error(`a WebP picture is at most ${WEBP_MAX_SIDE} px on a side and this one is ${width}×${height}; use png or jpeg`);
    }
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    bitmap.close();
    const blob = await canvas.convertToBlob({ type: "image/webp", quality: (quality ?? 80) / 100 });
    return new Uint8Array(await blob.arrayBuffer()).toBase64();
  }

  // optimizeForSpeed changes only how the file is packed.
  const CAPTURE_OPTIONS = ["format", "quality", "clip", "fromSurface", "captureBeyondViewport", "optimizeForSpeed"];

  // Reads the tab as it is: a hidden tab stays hidden.
  async function captureScreenshot(tabId, params) {
    const method = "Page.captureScreenshot";
    const unknown = Object.keys(params).find((name) => !CAPTURE_OPTIONS.includes(name));
    if (unknown) throw refusal(`${method} ${unknown}`, method);
    const { format = "png", quality, clip, fromSurface, captureBeyondViewport } = params;
    if (!["png", "jpeg", "webp"].includes(format)) throw new Error(`${method}: unknown format "${format}"`);
    if (fromSurface === false) throw refusal(`${method} fromSurface:false`, method);
    // Without the area to draw, only the part in view would come back.
    if (captureBeyondViewport && !clip) throw new Error("the size of the page could not be read, so it cannot be captured whole");

    const options = { format: format === "webp" ? "png" : format };
    if (format === "jpeg" && quality != null) options.quality = quality;
    let size = "";
    if (clip) {
      const { x, y, width, height, scale = 1 } = clip;
      const [geometry, zoom] = await Promise.all([inPage(tabId, _pageGeometry), chrome.tabs.getZoom(tabId)]);
      const dpr = geometry[2];
      options.rect = { x, y, width, height };
      // The protocol scales device pixels. Firefox replaces the screen's factor by
      // this one and still multiplies by the page zoom, which dpr already contains.
      options.scale = (scale * dpr) / zoom;
      size = ` of ${Math.round(width * scale * dpr)}×${Math.round(height * scale * dpr)} px`;
    }
    let url;
    try {
      url = await chrome.tabs.captureTab(tabId, options);
    } catch (err) {
      // Above about 65,000 px on a side Firefox draws nothing and gives no reason.
      throw new Error(`Firefox could not make a picture${size}: ${err.message}`);
    }
    const data = format === "webp" ? await toWebp(url, quality) : url.slice(url.indexOf(",") + 1);
    if (!data) throw new Error(`Firefox could not make a picture${size}`);
    return { data };
  }

  registerDomain("Page", { captureScreenshot });

  // ─── The code the tools send as text ────────────────────────
  // Firefox lets an add-on run no text as code in its own world, and a strict page
  // allows none in its world. So the tools' own expressions, and nothing else, have
  // a function here. tests/firefox-cdp-shim.test.mjs runs the tools against these.

  const GEOMETRY = "[innerWidth, innerHeight, devicePixelRatio, scrollX, scrollY]";
  const FIND_BY_REF = /^document\.querySelector\('\[data-autodom-ref="(e\d+)"\]'\)$/;
  const FIND_BY_SELECTOR = /^\(\(\) => \{ try \{ return document\.querySelector\((".*")\); \} catch \(_\) \{ return null; \} \}\)\(\) \|\| document\.querySelector\('\[__bmcp_uid=' \+ .*\)$/s;
  const INPUT_KIND = /^function \(\) \{ return this\.tagName === 'INPUT' && this\.type === 'file' \?/;

  // An element's objectId says how to find it, so nothing is kept in the page.
  function fileInputTarget(expression) {
    const ref = FIND_BY_REF.exec(expression)?.[1];
    if (ref) return { ref };
    const selector = FIND_BY_SELECTOR.exec(expression)?.[1];
    return selector ? { selector: JSON.parse(selector) } : null;
  }

  async function evaluate(tabId, { expression }) {
    if (expression === GEOMETRY) return { result: { type: "object", value: await inPage(tabId, _pageGeometry) } };
    const target = fileInputTarget(expression);
    if (!target) throw refusal("Runtime.evaluate");
    const { kind } = await inPage(tabId, _pageFileInput, [target]);
    return { result: { type: "object", ...(kind ? { objectId: JSON.stringify(target) } : { subtype: "null" }) } };
  }

  async function callFunctionOn(tabId, { objectId, functionDeclaration }) {
    if (!INPUT_KIND.test(functionDeclaration)) throw refusal("Runtime.callFunctionOn");
    const { kind } = await inPage(tabId, _pageFileInput, [JSON.parse(objectId)]);
    if (!kind) throw new Error("the element is no longer on the page");
    return { result: { type: "string", value: kind } };
  }

  registerDomain("Runtime", { evaluate, callFunctionOn });

  // ─── Files ──────────────────────────────────────────────────

  // An add-on cannot open a path; fileData is the contents, read by the AutoDOM server.
  async function setFileInputFiles(tabId, { objectId, fileData }) {
    if (!fileData?.length) throw new Error("the AutoDOM server sent no file contents");
    const { set } = await inPage(tabId, _pageFileInput, [JSON.parse(objectId), fileData]);
    if (set !== fileData.length) throw new Error("the file input changed or went away before it took the files");
  }

  registerDomain("DOM", { setFileInputFiles });
})();
