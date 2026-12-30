/**
 * AutoDOM tab recording in Firefox, which has neither tabCapture nor offscreen pages.
 *
 * AutoDOMFirefoxRecorder(message) takes the AUTODOM_REC_* messages of offscreen.js and gives
 * the same replies. The background page takes pictures of the tab, draws them on a canvas and
 * records that. So a tab in the background can be recorded, and there is no sound.
 */
(function () {
  "use strict";

  const FRAME_MS = 100; // 10 pictures a second; one takes about 10 ms
  const JPEG_QUALITY = 80;
  const FIRST_FRAME_MS = 5000;
  const NOTE = "This recording has no sound: Firefox gives add-ons none of a tab's audio. It takes about 10 pictures a second.";
  // As in offscreen.js.
  const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;
  const DEFAULT_MAX_DURATION_MS = 10 * 60 * 1000;
  const RELEASE_AFTER_MS = 10 * 60 * 1000;
  // Firefox suspends the background page after 30 s without a call that answers.
  const AWAKE_INTERVAL_MS = 20000;

  let current = null; // the recording that is starting or running
  let last = null; // { blob, objectUrl, timer, result } of the finished one, until it is released
  let awake = null;

  function keepAwake() {
    const wanted = !!(current || last);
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
  function draw({ canvas, context }, picture) {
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
  }

  function stopBecause(recording, reason, error) {
    if (recording.recorder.state === "inactive") return;
    recording.stopReason = reason;
    if (error) recording.recorderError = error;
    recording.recorder.stop();
  }

  async function shoot(recording) {
    while (recording === current) {
      const began = Date.now();
      try {
        const picture = await takePicture(recording.tabId);
        if (recording !== current) return picture.close();
        draw(recording, picture);
        recording.nextFrame();
      } catch (err) {
        // One picture that fails, during a page load for example, is left out.
        if (recording !== current) return;
        if (!(await chrome.tabs.get(recording.tabId).catch(() => null))) return stopBecause(recording, "tab closed");
        const refusal = await AutoDOMFirefoxAccess.pageRefusal(String(err?.message || err), recording.tabId);
        if (refusal) return stopBecause(recording, "error", refusal);
      }
      await new Promise((r) => setTimeout(r, Math.max(0, FRAME_MS - (Date.now() - began))));
    }
  }

  function finish(recording) {
    clearTimeout(recording.capTimer);
    for (const track of recording.stream.getTracks()) track.stop();
    const blob = new Blob(recording.chunks, { type: recording.mimeType });
    const objectUrl = URL.createObjectURL(blob);
    const result = {
      ok: true,
      mimeType: recording.mimeType,
      sizeBytes: blob.size,
      durationMs: Date.now() - recording.startedAt,
      objectUrl,
      ...(recording.stopReason && { stopReason: recording.stopReason }),
      ...(recording.recorderError && { recorderError: recording.recorderError }),
    };
    last = { blob, objectUrl, result, timer: setTimeout(release, RELEASE_AFTER_MS) };
    current = null;
    keepAwake();
    return result;
  }

  function release() {
    const freedBytes = last?.blob.size ?? 0;
    if (last) {
      clearTimeout(last.timer);
      URL.revokeObjectURL(last.objectUrl);
    }
    last = null;
    keepAwake();
    return { ok: true, freedBytes };
  }

  async function start({ tabId, mimeType: wanted, videoBitsPerSecond, maxDurationSec, maxBytes }) {
    if (current) return { ok: false, error: "recorder already running" };
    if (tabId == null) return { ok: false, error: "missing tabId" };
    release();
    const recording = (current = { tabId, chunks: [], bytes: 0, startedAt: Date.now() });
    keepAwake();
    try {
      let timer;
      const late = new Promise((_, reject) => (timer = setTimeout(reject, FIRST_FRAME_MS, new Error("Firefox could not make a picture of the tab in time"))));
      const picture = await Promise.race([takePicture(tabId), late]).finally(() => clearTimeout(timer));

      const canvas = document.createElement("canvas");
      // The encoder wants even sides.
      canvas.width = Math.max(2, picture.width & ~1);
      canvas.height = Math.max(2, picture.height & ~1);
      Object.assign(recording, { canvas, context: canvas.getContext("2d", { alpha: false }) });
      const stream = (recording.stream = canvas.captureStream(0));
      const [track] = stream.getVideoTracks();
      recording.nextFrame = () => (track.requestFrame ? track.requestFrame() : stream.requestFrame());

      const mimeType = (recording.mimeType = wanted && MediaRecorder.isTypeSupported(wanted) ? wanted : "video/webm;codecs=vp8");
      const recorder = (recording.recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: videoBitsPerSecond || 2_500_000 }));
      const byteCap = maxBytes > 0 ? maxBytes : DEFAULT_MAX_BYTES;
      recorder.ondataavailable = ({ data }) => {
        if (!data?.size) return;
        recording.chunks.push(data);
        recording.bytes += data.size;
        if (recording.bytes >= byteCap) stopBecause(recording, "size cap");
      };
      recorder.onerror = (event) => stopBecause(recording, "error", String(event?.error?.message || "recorder error"));
      recording.stopped = new Promise((resolve) => (recorder.onstop = () => resolve(finish(recording))));
      recorder.start(1000);
      recording.startedAt = Date.now();
      draw(recording, picture);
      recording.nextFrame();
      recording.capTimer = setTimeout(() => stopBecause(recording, "duration cap"), maxDurationSec > 0 ? maxDurationSec * 1000 : DEFAULT_MAX_DURATION_MS);
      void shoot(recording);
      return { ok: true, mimeType, note: NOTE };
    } catch (err) {
      for (const track of recording.stream?.getTracks() ?? []) track.stop();
      current = null;
      keepAwake();
      const message = String(err?.message || err);
      return { ok: false, error: (await AutoDOMFirefoxAccess.pageRefusal(message, tabId)) ?? message };
    }
  }

  async function stop() {
    if (current?.stopped) {
      if (current.recorder.state !== "inactive") current.recorder.stop();
      return current.stopped;
    }
    // Stopped by a cap before the caller asked: hand back that result.
    return last ? last.result : { ok: false, error: "no active recording" };
  }

  function status() {
    const running = current?.recorder?.state === "recording" ? current : null;
    return {
      ok: true,
      recording: !!running,
      sizeBytes: running ? running.bytes : 0,
      durationMs: running ? Date.now() - running.startedAt : 0,
      mimeType: running ? running.mimeType : null,
      heldBytes: last ? last.blob.size : 0,
      lastObjectUrl: last ? last.objectUrl : null,
      ...(last?.result.stopReason && { stopReason: last.result.stopReason }),
    };
  }

  const HANDLERS = { AUTODOM_REC_START: start, AUTODOM_REC_STOP: stop, AUTODOM_REC_STATUS: status, AUTODOM_REC_RELEASE: release };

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
