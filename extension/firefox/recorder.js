/**
 * AutoDOM tab recording in Firefox, which has neither tabCapture nor offscreen pages.
 *
 * AutoDOMFirefoxRecorder(message) takes the AUTODOM_REC_* messages of offscreen.js and gives
 * the same replies. The background page takes pictures of the tab and draws them on a canvas;
 * common/tab-recorder.js records that. So a tab in the background can be recorded, and there
 * is no sound.
 */
(function () {
  "use strict";

  const FRAME_MS = 100; // 10 pictures a second; one takes about 10 ms
  const JPEG_QUALITY = 80;
  const FIRST_FRAME_MS = 5000;
  const NOTE = "This recording has no sound: Firefox gives add-ons none of a tab's audio. It takes about 10 pictures a second.";
  // Firefox suspends the background page after 30 s without a call that answers.
  const AWAKE_INTERVAL_MS = 20000;

  let current = null; // { tabId, canvas, context, nextFrame }: what is starting or being recorded
  let awake = null;

  const recorder = AutoDOMTabRecorder.make({
    changed() {
      if (current?.began && !recorder.isRecording()) end();
      keepAwake();
    },
  });

  function end() {
    current = null;
    AutoDOMFirefoxRecorder.onChange?.(null);
  }

  // Also while a finished video is held: it is gone with the page.
  function keepAwake() {
    const wanted = !!current || recorder.status().heldBytes > 0;
    if (wanted === (awake !== null)) return;
    if (wanted) {
      awake = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), AWAKE_INTERVAL_MS);
    } else {
      clearInterval(awake);
      awake = null;
    }
  }

  async function takePicture(tabId) {
    // scale 1: the page's own pixels, not twice as many on a sharp screen.
    const url = await AutoDOMFirefoxAccess.captureTab(tabId, { format: "jpeg", quality: JPEG_QUALITY, scale: 1 });
    const bytes = Uint8Array.fromBase64(url.slice(url.indexOf(",") + 1));
    return createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
  }

  // The video keeps the size it began with; a tab that changes its own is fitted into it.
  function show({ canvas, context, nextFrame }, picture) {
    const { width, height } = canvas;
    if ((picture.width & ~1) === width && (picture.height & ~1) === height) {
      context.drawImage(picture, 0, 0);
    } else {
      const fit = Math.min(width / picture.width, height / picture.height);
      const [w, h] = [picture.width * fit, picture.height * fit];
      context.fillRect(0, 0, width, height);
      context.drawImage(picture, (width - w) / 2, (height - h) / 2, w, h);
    }
    picture.close();
    nextFrame();
  }

  async function shoot(tab) {
    while (tab === current) {
      const began = Date.now();
      try {
        const picture = await takePicture(tab.tabId);
        if (tab !== current) return picture.close();
        show(tab, picture);
      } catch (err) {
        if (tab !== current) return;
        if (err?.noAccess) return recorder.autoStop("error", err.message);
        // One picture that fails, during a page load for example, is left out.
        if (!(await chrome.tabs.get(tab.tabId).catch(() => null))) return tab === current && recorder.autoStop("tab closed");
      }
      await new Promise((r) => setTimeout(r, Math.max(0, FRAME_MS - (Date.now() - began))));
    }
  }

  async function start({ tabId, ...options }) {
    if (current) return { ok: false, error: "recorder already running" };
    if (tabId == null) return { ok: false, error: "missing tabId" };
    recorder.release();
    const tab = (current = { tabId });
    keepAwake();
    let reply;
    try {
      let timer;
      const late = new Promise((_, reject) => (timer = setTimeout(reject, FIRST_FRAME_MS, new Error("Firefox could not make a picture of the tab in time"))));
      const picture = await Promise.race([takePicture(tabId), late]).finally(() => clearTimeout(timer));
      const canvas = document.createElement("canvas");
      // The encoder wants even sides.
      canvas.width = Math.max(2, picture.width & ~1);
      canvas.height = Math.max(2, picture.height & ~1);
      const stream = canvas.captureStream(0);
      const [track] = stream.getVideoTracks();
      Object.assign(tab, {
        canvas,
        context: canvas.getContext("2d", { alpha: false }),
        nextFrame: () => (track.requestFrame ? track.requestFrame() : stream.requestFrame()),
      });
      reply = recorder.begin(stream, options);
      if (reply.ok) {
        tab.began = true;
        show(tab, picture);
      }
    } catch (err) {
      reply = { ok: false, error: String(err?.message || err) };
    }
    if (!reply.ok) {
      current = null;
      keepAwake();
      return reply;
    }
    void shoot(tab);
    AutoDOMFirefoxRecorder.onChange?.(tabId);
    return { ...reply, note: NOTE };
  }

  const HANDLERS = {
    AUTODOM_REC_START: start,
    AUTODOM_REC_STOP: () => recorder.stop(),
    AUTODOM_REC_STATUS: () => recorder.status(),
    AUTODOM_REC_RELEASE: () => recorder.release(),
  };

  // onChange(tabId | null): that tab is being recorded from now on, or none any more.
  globalThis.AutoDOMFirefoxRecorder = async (message) => {
    const handle = HANDLERS[message?.type];
    if (!handle) return { ok: false, error: `unknown recorder message: ${message?.type}` };
    try {
      return await handle(message);
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  };
})();
