/**
 * AutoDOM: "Automation running" on the page the user looks at, with Stop.
 *
 * The service worker injects this when a chat run starts (and again when the page
 * reloads or the user switches tabs) and says how the run goes with
 * AGENT_RUN_STATE_CHANGED. The page shares the document, so everything sits in a
 * closed shadow root, and the only thing it can ask for is to stop the run, on a
 * real click. The chat itself lives in the side panel.
 */
(function () {
  if (globalThis.__autodomRunIndicator) return;
  globalThis.__autodomRunIndicator = true;

  const FEATURES_KEY = "autodom.features";
  const CSS = `
    :host { all: initial; }
    .frame {
      position: fixed; inset: 0; z-index: 2147483646; pointer-events: none; box-sizing: border-box;
      border: 2px solid rgba(249, 115, 22, .55);
    }
    .pill {
      position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
      display: flex; align-items: center; gap: 8px; padding: 6px 6px 6px 12px; border-radius: 999px;
      font: 500 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: #f5f5f5; background: rgba(27, 29, 28, .94); border: 1px solid rgba(249, 115, 22, .55);
      box-shadow: 0 4px 16px rgba(0, 0, 0, .3);
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #f97316; animation: beat 1.4s ease-in-out infinite; }
    @keyframes beat { 50% { opacity: .35; } }
    button {
      all: unset; box-sizing: border-box; padding: 5px 12px; border-radius: 999px; cursor: pointer;
      font-weight: 600; color: #fff; background: #c2410c;
    }
    button:focus-visible { outline: 2px solid #f97316; outline-offset: 2px; }
    @media (prefers-reduced-motion: reduce) { .dot { animation: none; } }
    @media print { .frame, .pill { display: none; } }
  `;

  let run = null; // the run's id while one is active
  let wanted = true; // Features > Overlays > "Automation running"
  let host = null;

  function draw() {
    if (!run || !wanted) {
      host?.remove();
      host = null;
      return;
    }
    if (host?.isConnected) return;
    host = document.createElement("div");
    host.id = "__autodom_run_indicator"; // screenshots leave it out by this id
    host.setAttribute("data-autodom-ui", "");
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = CSS;
    const frame = document.createElement("div");
    frame.className = "frame";
    const pill = document.createElement("div");
    pill.className = "pill";
    pill.setAttribute("role", "status");
    const dot = document.createElement("span");
    dot.className = "dot";
    const text = document.createElement("span");
    text.textContent = "Automation running";
    const stop = document.createElement("button");
    stop.type = "button";
    stop.textContent = "Stop";
    let stopping = false;
    stop.addEventListener("click", (event) => {
      if (!event.isTrusted || stopping) return;
      stopping = true;
      stop.textContent = "Stopping…";
      try {
        chrome.runtime.sendMessage({ type: "STOP_AGENT_RUN", runId: run }, (res) => {
          void chrome.runtime.lastError;
          if (res?.ok) return; // it goes when the worker says the run has ended
          run = null;
          draw();
        });
      } catch (_) {}
    });
    pill.append(dot, text, stop);
    root.append(style, frame, pill);
    document.documentElement.append(host);
  }

  const setWanted = (features) => {
    wanted = features?.overlayAutomationRunning !== false;
    draw();
  };
  try {
    chrome.storage.local.get([FEATURES_KEY], (got) => {
      void chrome.runtime.lastError;
      setWanted(got?.[FEATURES_KEY]);
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes[FEATURES_KEY]) setWanted(changes[FEATURES_KEY].newValue);
    });
    chrome.runtime.onMessage.addListener((message) => {
      if (message?.type !== "AGENT_RUN_STATE_CHANGED") return;
      run = message.active ? message.runId || "active" : null;
      draw();
    });
  } catch (_) {}
})();
