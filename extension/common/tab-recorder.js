/**
 * AutoDOM: records a video stream of a tab. offscreen.js brings it the stream Chromium
 * captures, firefox/recorder.js one made of pictures. No chrome.* here.
 *
 *   const recorder = AutoDOMTabRecorder.make({ changed })
 *   recorder.begin(stream, { mimeType, videoBitsPerSecond, maxDurationSec, maxBytes })
 *     → { ok, mimeType }
 *   recorder.stop()    → { ok, mimeType, sizeBytes, durationMs, objectUrl, stopReason?, recorderError? }
 *   recorder.status()  → { ok, recording, sizeBytes, durationMs, mimeType, heldBytes, lastObjectUrl, stopReason? }
 *   recorder.release() → { ok, freedBytes }   (revokes the objectUrl, drops the blob)
 *   recorder.autoStop(reason, error?)         a cap, or whoever feeds the stream
 *
 * changed(): it stopped, or the finished recording was released.
 */
(function () {
  // A finished recording is held only until it is downloaded (the worker sends
  // AUTODOM_REC_RELEASE), finish_session, the next start, or
  // RELEASE_AFTER_MS — about 19 MB per minute at the default bitrate.
  const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;
  const DEFAULT_MAX_DURATION_MS = 10 * 60 * 1000;
  const RELEASE_AFTER_MS = 10 * 60 * 1000;

  function make({ changed = () => {} } = {}) {
    let recorder = null;
    let chunks = [];
    let chunkBytes = 0;
    let mimeType = "video/webm";
    let stream = null;
    let startedAt = 0;
    let stopped = null; // Promise of the stop result for the current recording
    let stopReason = null;
    let recorderError = null;
    let capTimer = null;
    let releaseTimer = null;
    let lastBlob = null;
    let lastObjectUrl = null;

    function _stopStream() {
      try { stream && stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      stream = null;
      clearTimeout(capTimer);
      capTimer = null;
    }

    function _reset() {
      try { recorder && recorder.state !== "inactive" && recorder.stop(); } catch (_) {}
      _stopStream();
      recorder = null;
      chunks = [];
      chunkBytes = 0;
      startedAt = 0;
    }

    function release() {
      clearTimeout(releaseTimer);
      releaseTimer = null;
      const freedBytes = lastBlob ? lastBlob.size : 0;
      if (lastObjectUrl) URL.revokeObjectURL(lastObjectUrl);
      lastObjectUrl = null;
      lastBlob = null;
      changed();
      return { ok: true, freedBytes };
    }

    const isRecording = () => !!recorder && recorder.state === "recording";

    function autoStop(reason, error) {
      if (error) recorderError = error;
      if (!recorder || recorder.state === "inactive") return;
      stopReason = reason;
      try { recorder.stop(); } catch (_) {}
    }

    function finalize() {
      const durationMs = Date.now() - startedAt;
      try {
        lastBlob = new Blob(chunks, { type: mimeType });
        lastObjectUrl = URL.createObjectURL(lastBlob);
        return {
          ok: true,
          mimeType,
          sizeBytes: lastBlob.size,
          durationMs,
          objectUrl: lastObjectUrl,
          ...(stopReason && { stopReason }),
          ...(recorderError && { recorderError }),
        };
      } catch (err) {
        return { ok: false, error: String(err && err.message) };
      } finally {
        chunks = [];
        chunkBytes = 0;
        _stopStream();
        recorder = null;
        releaseTimer = setTimeout(release, RELEASE_AFTER_MS);
        changed();
      }
    }

    function begin(newStream, { mimeType: mt, videoBitsPerSecond, maxDurationSec, maxBytes }) {
      stream = newStream;
      try {
        mimeType = (mt && MediaRecorder.isTypeSupported(mt)) ? mt
          : (MediaRecorder.isTypeSupported("video/webm;codecs=vp9,opus") ? "video/webm;codecs=vp9,opus" : "video/webm");
        recorder = new MediaRecorder(stream, {
          mimeType,
          videoBitsPerSecond: videoBitsPerSecond || 2_500_000,
        });
        chunks = [];
        chunkBytes = 0;
        stopReason = null;
        recorderError = null;
        const byteCap = maxBytes > 0 ? maxBytes : DEFAULT_MAX_BYTES;
        recorder.ondataavailable = (ev) => {
          if (!ev.data || !ev.data.size) return;
          chunks.push(ev.data);
          chunkBytes += ev.data.size;
          if (chunkBytes >= byteCap) autoStop("size cap");
        };
        recorder.onerror = (ev) => autoStop("error", String((ev && ev.error && ev.error.message) || "recorder error"));
        stopped = new Promise((resolve) => { recorder.onstop = () => resolve(finalize()); });
        recorder.start(1000); // 1s chunk cadence
        startedAt = Date.now();
        capTimer = setTimeout(
          () => autoStop("duration cap"),
          maxDurationSec > 0 ? maxDurationSec * 1000 : DEFAULT_MAX_DURATION_MS,
        );
        return { ok: true, mimeType };
      } catch (err) {
        _reset();
        return { ok: false, error: "MediaRecorder failed: " + (err && err.message) };
      }
    }

    async function stop() {
      if (recorder && recorder.state !== "inactive") {
        try { recorder.stop(); } catch (err) {
          return { ok: false, error: String(err && err.message) };
        }
        return await stopped;
      }
      // Stopped by a cap before the caller asked: hand back that result.
      if (stopped && lastBlob) return await stopped;
      return { ok: false, error: "no active recording" };
    }

    function status() {
      const recording = isRecording();
      return {
        ok: true,
        recording,
        sizeBytes: recording ? chunkBytes : 0,
        durationMs: recording ? (Date.now() - startedAt) : 0,
        mimeType: recording ? mimeType : null,
        heldBytes: lastBlob ? lastBlob.size : 0,
        lastObjectUrl: lastObjectUrl || null,
        ...(stopReason && { stopReason }),
      };
    }

    return { begin, stop, status, release, autoStop, isRecording };
  }

  globalThis.AutoDOMTabRecorder = { make };
})();
