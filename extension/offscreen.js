/**
 * AutoDOM offscreen document.
 *
 * Two responsibilities:
 *   1. Keepalive heartbeat (optional, gated by user setting in the SW) so
 *      long MCP sessions keep the service worker warm.
 *   2. Tab recorder host — owns the MediaStream returned by tabCapture and
 *      hands it to the recorder in common/tab-recorder.js. The service worker relays messages tagged
 *      with `__autodom_recorder: true` to this document.
 *
 * Recorder protocol (request → response):
 *   { type: "AUTODOM_REC_START", streamId, mimeType, videoBitsPerSecond, maxDurationSec, maxBytes }
 *     → { ok, mimeType }
 *   { type: "AUTODOM_REC_STOP" }
 *     → { ok, mimeType, sizeBytes, durationMs, objectUrl }
 *   { type: "AUTODOM_REC_STATUS" }
 *     → { ok, recording, sizeBytes, durationMs, mimeType, heldBytes }
 *   { type: "AUTODOM_REC_RELEASE" }
 *     → { ok, freedBytes }   (revokes the objectUrl, drops the blob)
 *
 * The objectUrl is created via URL.createObjectURL(blob) inside this
 * document. The chat panel saves it through the SW's
 * DOWNLOAD_LAST_RECORDING handler (chrome.downloads), which releases the
 * recording here once the download completes.
 */

(function () {
  // ── Keepalive (existing behaviour) ────────────────────────
  setInterval(() => {
    try {
      chrome.runtime.sendMessage({ type: "SW_KEEPALIVE" }).catch(() => {});
    } catch (_) {}
  }, 20_000);

  // ── Recorder (common/tab-recorder.js), fed with the tab's own stream ──
  const recorder = AutoDOMTabRecorder.make();

  async function startRecording({ streamId, ...options }) {
    if (recorder.isRecording()) {
      return { ok: false, error: "recorder already running" };
    }
    if (!streamId) return { ok: false, error: "missing streamId" };
    recorder.release();
    let stream;
    try {
      // Chrome's tabCapture stream id is consumed by getUserMedia with a
      // mandatory chromeMediaSource constraint. Video is required.
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId },
        },
        video: {
          mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId },
        },
      });
    } catch (err) {
      return { ok: false, error: "getUserMedia failed: " + (err && err.message) };
    }
    return recorder.begin(stream, options);
  }

  // Route only recorder-tagged messages.
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    // The service worker only: it has no tab, a script in a web page does.
    if (sender?.id !== chrome.runtime.id || sender.tab) return false;
    if (!msg || !msg.__autodom_recorder) return false;
    const handle = async () => {
      try {
        switch (msg.type) {
          case "AUTODOM_REC_START":
            return await startRecording(msg);
          case "AUTODOM_REC_STOP":
            return await recorder.stop();
          case "AUTODOM_REC_STATUS":
            return recorder.status();
          case "AUTODOM_REC_RELEASE":
            return recorder.release();
          default:
            return { ok: false, error: "unknown recorder message: " + msg.type };
        }
      } catch (err) {
        return { ok: false, error: String(err && err.message) };
      }
    };
    handle().then(sendResponse);
    return true; // async response
  });
})();
