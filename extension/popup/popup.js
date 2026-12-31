/**
 * AutoDOM — Popup Controller
 * Manages the popup UI: Status, Security, Config, Chat, Features and Logs tabs.
 * Lets the user connect to the MCP server, configure Ask Before Act, the AI
 * provider and feature flags, and read the extension log.
 */

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

const DOM = {
  appVersion: $("#appVersion"),
  checkUpdateBtn: $("#checkUpdateBtn"),
  actionBtn: $("#actionBtn"),
  actionBtnText: $("#actionBtnText"),
  portInput: $("#portInput"),
  portMismatchHint: $("#portMismatchHint"),
  portMismatchText: $("#portMismatchText"),
  portMismatchFixBtn: $("#portMismatchFixBtn"),
  statusCard: $("#statusCard"),
  statusLabel: $("#statusLabel"),
  statusDetail: $("#statusDetail"),
  tabUrl: $("#tabUrl"),
  logContainer: $("#logContainer"),
  logFilter: $("#logFilter"),
  logClear: $("#logClear"),
  useBrowserBtn: $("#useBrowserBtn"),
  browsersBlock: $("#browsersBlock"),
  browsersList: $("#browsersList"),
  autoUpdateToggle: $("#autoUpdateToggle"),
  periodicUpdateCheckToggle: $("#periodicUpdateCheckToggle"),
  periodicUpdateCheckRow: $("#periodicUpdateCheckRow"),
  updateHint: $("#updateHint"),
  updatePolicyNotice: $("#updatePolicyNotice"),
  updatePolicyNoticeText: $("#updatePolicyNoticeText"),
  updatePolicyCommand: $("#updatePolicyCommand"),
  copyUpdatePolicyCommandBtn: $("#copyUpdatePolicyCommandBtn"),
  clearExtensionCacheBtn: $("#clearExtensionCacheBtn"),
  enableTabRecordingBtn: $("#enableTabRecordingBtn"),
  tabRecordingPermStatus: $("#tabRecordingPermStatus"),
  aiChatBtn: $("#aiChatBtn"),
  providerSelect: $("#providerSelect"),
  providerApiKey: $("#providerApiKey"),
  providerModel: $("#providerModel"),
  providerBaseUrl: $("#providerBaseUrl"),
  providerCliKind: $("#providerCliKind"),
  providerCliBinary: $("#providerCliBinary"),
  providerCliExtraArgs: $("#providerCliExtraArgs"),
  providerCliModelGroup: $("#providerCliModelGroup"),
  providerCliModelSelect: $("#providerCliModelSelect"),
  providerCliModelCustom: $("#providerCliModelCustom"),
  cliModelStatus: $("#cliModelStatus"),
  cliRefreshModelsBtn: $("#cliRefreshModelsBtn"),
  cliRescanBtn: $("#cliRescanBtn"),
  cliSummary: $("#cliSummary"),
  cliAdvanced: $("#cliAdvanced"),
  providerEnabledToggle: $("#providerEnabledToggle"),
  providerPreset: $("#providerPreset"),
  providerMode: $("#providerMode"),
  providerModeHint: $("#providerModeHint"),
  providerPresetGroup: $("#providerPresetGroup"),
  providerSelectGroup: $("#providerSelectGroup"),
  saveProviderBtn: $("#saveProviderBtn"),
  testProviderBtn: $("#testProviderBtn"),
  checkCliBtn: $("#checkCliBtn"),
  providerStatus: $("#providerStatus"),
  cliPromptBox: $("#cliPromptBox"),
  cliPromptText: $("#cliPromptText"),
  cliPromptInstall: $("#cliPromptInstall"),
  cliPromptUseDefault: $("#cliPromptUseDefault"),
  cliPromptInstallBtn: $("#cliPromptInstallBtn"),
  cliPromptCopyBtn: $("#cliPromptCopyBtn"),
  cliPromptDocsBtn: $("#cliPromptDocsBtn"),
  rateLimitToggle: $("#rateLimitToggle"),
  rateLimitMax: $("#rateLimitMax"),
  rateLimitWindow: $("#rateLimitWindow"),
  rateLimitSettings: $("#rateLimitSettings"),
  confirmSubmitToggle: $("#confirmSubmitToggle"),
  tabIsolationToggle: $("#tabIsolationToggle"),
  popupToast: $("#popupToast"),
  noticeArea: $("#noticeArea"),
  installLine: $("#installLine"),
  installState: $("#installState"),
  toolSelect: $("#toolSelect"),
  toolWhere: $("#toolWhere"),
  toolSnippet: $("#toolSnippet"),
  toolSnippetLabel: $("#toolSnippetLabel"),
  extensionDirPath: $("#extensionDirPath"),
  moveDetails: $("#moveDetails"),
  moveInstallLine: $("#moveInstallLine"),
};

let isConnected = false;
// Last { link, browsers } from the service worker; rendered by updateUI().
let linkStatus = {};
// The command the setup hints name, from GET_STATUS.setupCommand (the worker decides: setup.sh
// for a clone or share bundle, `autodom setup` otherwise), and whether that command is the
// folder's setup script (GET_STATUS.setupIsScript), which is re-run rather than run.
let setupCommand = "autodom setup";
let setupIsScript = false;
// Last good GET_STATUS / STATUS_UPDATE payload (null when none yet or the worker is
// unreachable). The notice area is drawn from it by renderNotices().
let latestStatus = null;
// chrome.storage.local.noticeDismissals: { migrate?: {until}|{forever:true}, elsewhere?: {version} }
let noticeDismissals = {};
// Config tab: the tool picked in "Connect your tools", the stored bridge port, and the
// last GET_INSTALL_INFO answer (null until the worker answers).
let configTool = null;
let configPort = 9876;
let installInfo = null;
let bridgeCheckVerdict = null; // last Bridge check verdict: ok | warn | fail
let bridgeAutoCheck = null; // set by initBridgeCheck()

const REFRESH_GLYPH = "↻";
const UPDATE_LABEL = "Update";
const OFFICIAL_EXTENSION_ID = "kpjdffgogiajnkajnjneiboaincnaokf";
const AUTO_UPDATE_STORAGE_KEY = "autodomAutoUpdateEnabled";
const PERIODIC_UPDATE_CHECKS_STORAGE_KEY = "autodomPeriodicUpdateChecksEnabled";
const AVAILABLE_UPDATE_STORAGE_KEY = "availableUpdate";
const SELF_UPDATE_STORAGE_KEY = "selfUpdateStatus";
const UPDATE_INSTALL_INTERVENTION_VERSION_KEY =
  "autodomUpdateInstallInterventionVersion";

function compareExtensionVersions(a, b) {
  const left = String(a || "").split(".");
  const right = String(b || "").split(".");
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const l = Number.parseInt(left[i] || "0", 10) || 0;
    const r = Number.parseInt(right[i] || "0", 10) || 0;
    if (l !== r) return l > r ? 1 : -1;
  }
  return 0;
}

function isVersionNewerThanCurrent(version) {
  const normalized = String(version || "").trim();
  if (!normalized || normalized === "?") return false;
  const currentVersion = chrome.runtime.getManifest?.().version || "";
  return compareExtensionVersions(normalized, currentVersion) > 0;
}

function getUpdatePolicyInstallCommand() {
  return `sudo AUTODOM_EXTENSION_ID=${OFFICIAL_EXTENSION_ID} ./enterprise/install.sh`;
}

// Returns true when the extension is loaded as an unpacked dev build.
// chrome.management.getSelf() does not require the `management` permission.
// Cached because paintUpdateButton() is synchronous but needs to know whether
// the CRX path can ever apply. Populated on first await of isUnpackedInstall().
let _unpackedInstallCache = null;

// True from the moment a bridge download starts until the tracker settles, so
// runUpdateCheck's finally block cannot re-enable the button mid-download.
let _bridgeUpdateInFlight = false;

async function isUnpackedInstall() {
  if (_unpackedInstallCache !== null) return _unpackedInstallCache;
  try {
    if (!chrome.management?.getSelf) return false;
    const info = await new Promise((resolve) => {
      chrome.management.getSelf((i) => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve(i);
      });
    });
    _unpackedInstallCache = info?.installType === "development";
    return _unpackedInstallCache;
  } catch (_) {
    return false;
  }
}

// `mode: "bridge"` is for unpacked installs, where Chrome was never going to
// apply a CRX and the managed-policy advice would be a red herring — the
// bridge's own error is the actionable message.
function showUpdatePolicyNotice(version, reason = "", mode = "policy") {
  if (!DOM.updatePolicyNotice) return;
  const normalizedVersion = String(version || "").trim();
  const currentVersion = chrome.runtime.getManifest?.().version || "";
  const versionText =
    normalizedVersion && normalizedVersion !== "?"
      ? ` v${currentVersion} → v${normalizedVersion}`
      : "";
  if (DOM.updatePolicyNoticeText) {
    DOM.updatePolicyNoticeText.textContent =
      mode === "bridge"
        ? `AutoDOM${versionText} is available. This is an unpacked install, so the ` +
          "MCP bridge applies updates on disk. " +
          (reason || "Start the bridge, then click Update again.")
        : `AutoDOM${versionText} is available, but Chrome is not applying it. ` +
          "This usually means AutoDOM was loaded unpacked or the managed-policy installer was not run with admin permission. " +
          "Ask an admin to run this from the extracted AutoDOM share folder, then restart Chrome / Edge / Brave." +
          (reason ? ` (${reason})` : "");
  }
  if (DOM.updatePolicyCommand) {
    DOM.updatePolicyCommand.textContent =
      mode === "bridge" ? "bash update.sh" : getUpdatePolicyInstallCommand();
    // Only a clone or a share bundle has update.sh; the npm install's folder does not.
    const none = mode === "bridge" && !setupIsScript;
    DOM.updatePolicyCommand.style.display = none ? "none" : "";
    if (DOM.copyUpdatePolicyCommandBtn) DOM.copyUpdatePolicyCommandBtn.style.display = none ? "none" : "";
  }
  DOM.updatePolicyNotice.style.display = "";
}

function hideUpdatePolicyNotice() {
  if (DOM.updatePolicyNotice) {
    DOM.updatePolicyNotice.style.display = "none";
  }
}

function shouldPromptUpdateInstallIntervention(availableUpdate) {
  if (!availableUpdate || !isVersionNewerThanCurrent(availableUpdate.version)) {
    return false;
  }
  const runtimeStatus = String(availableUpdate.runtimeStatus || "").toLowerCase();
  // Legacy builds wrote apply_not_effective after a very short reload race,
  // which produced a false "permission/manual intervention needed" warning.
  // Only show that warning for future states that explicitly opt in.
  return (
    runtimeStatus === "apply_not_effective" &&
    availableUpdate.manualInterventionRequired === true
  );
}

async function maybeShowUpdateInstallInterventionPrompt(availableUpdate) {
  if (!shouldPromptUpdateInstallIntervention(availableUpdate)) return;
  const version = String(availableUpdate?.version || "").trim();
  if (!version || version === "?") return;
  try {
    const stored = await chrome.storage.local.get(
      UPDATE_INSTALL_INTERVENTION_VERSION_KEY,
    );
    const alreadyShown = stored?.[UPDATE_INSTALL_INTERVENTION_VERSION_KEY] || "";
    if (alreadyShown === version) return;
    showPopupToast(
      `v${version} is available but couldn't apply automatically. ${setupIsScript ? `Re-run ${setupCommand}` : `Run ${setupCommand}`}, or update manually via your browser's Extensions page.`,
      "warn",
      5200,
    );
    await chrome.storage.local.set({
      [UPDATE_INSTALL_INTERVENTION_VERSION_KEY]: version,
    });
  } catch (_) {}
}

// Render the ↻ button in idle, manifest-found, or ready-to-apply states.
// The service worker stores availableUpdate after it sees a newer published
// manifest and pendingUpdate after Chrome has downloaded a CRX to apply.
function paintUpdateButton(pending, available) {
  const btn = DOM.checkUpdateBtn;
  const versionEl = DOM.appVersion;
  if (!btn) return;
  const readyUpdate =
    pending && isVersionNewerThanCurrent(pending.version) ? pending : null;
  const foundUpdate =
    !readyUpdate && available && isVersionNewerThanCurrent(available.version)
      ? available
      : null;
  const update = readyUpdate || foundUpdate;
  if (update) {
    const state = readyUpdate ? "ready" : "found";
    btn.classList.add("has-update");
    btn.dataset.updateState = state;
    btn.textContent = UPDATE_LABEL;
    btn.title =
      state === "ready"
        ? `Update to v${update.version} ready — click to apply`
        : `v${update.version} found — click to ask Chrome to install it`;
    btn.setAttribute("aria-label", `Update to v${update.version}`);
    if (versionEl) {
      const blocked = state === "found" && shouldPromptUpdateInstallIntervention(foundUpdate);
      versionEl.textContent = blocked
        ? `v${chrome.runtime.getManifest().version} → v${update.version} (auto-apply blocked)`
        : `v${chrome.runtime.getManifest().version} → v${update.version}`;
    }
    if (state === "found") {
      if (_unpackedInstallCache === true) {
        showUpdatePolicyNotice(update.version, "", "bridge");
      } else {
        showUpdatePolicyNotice(
          update.version,
          shouldPromptUpdateInstallIntervention(foundUpdate)
            ? "manual install required"
            : "update detected but not downloaded by Chrome yet",
        );
        void maybeShowUpdateInstallInterventionPrompt(foundUpdate);
      }
    } else {
      hideUpdatePolicyNotice();
    }
  } else {
    btn.classList.remove("has-update");
    delete btn.dataset.updateState;
    btn.textContent = REFRESH_GLYPH;
    btn.title = "Check for updates";
    btn.setAttribute("aria-label", "Check for updates");
    if (versionEl) {
      versionEl.textContent = `v${chrome.runtime.getManifest().version}`;
    }
    hideUpdatePolicyNotice();
  }
}

async function readLocalStorage(keys, context) {
  try {
    const result = await chrome.storage.local.get(keys);
    if (result && typeof result === "object") return result;
    console.warn(
      `[AutoDOM Popup] ${context} storage read returned no data; using defaults.`,
    );
    return {};
  } catch (err) {
    console.warn(
      `[AutoDOM Popup] ${context} storage read failed:`,
      err?.message || err,
    );
    return {};
  }
}

async function readUpdateState() {
  try {
    const { pendingUpdate, availableUpdate } = await readLocalStorage(
      ["pendingUpdate", AVAILABLE_UPDATE_STORAGE_KEY],
      "update state",
    );
    return {
      pendingUpdate: pendingUpdate || null,
      availableUpdate: availableUpdate || null,
    };
  } catch (_) {
    return { pendingUpdate: null, availableUpdate: null };
  }
}

async function readPendingUpdate() {
  const { pendingUpdate } = await readUpdateState();
  return pendingUpdate;
}

async function waitForPendingUpdate(maxWaitMs = 5000, intervalMs = 250) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() <= deadline) {
    const pendingUpdate = await readPendingUpdate();
    if (pendingUpdate && isVersionNewerThanCurrent(pendingUpdate.version)) {
      return pendingUpdate;
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return null;
}

async function applyPendingUpdate() {
  const btn = DOM.checkUpdateBtn;
  const versionEl = DOM.appVersion;
  if (btn) {
    btn.disabled = true;
    btn.textContent = "updating…";
  }
  try {
    // Asks the service worker to call chrome.runtime.reload(), which unloads
    // the SW and applies the pre-downloaded CRX. The popup will then close
    // automatically as the extension reloads.
    const result = await sendRuntimeMessage({ type: "AUTODOM_APPLY_UPDATE" });
    if (result?.error || result?.success === false) {
      try { chrome.runtime.reload(); } catch (_) {}
      return;
    }
    if (result && result.ok === false) {
      const { pendingUpdate, availableUpdate } = await readUpdateState();
      paintUpdateButton(pendingUpdate, availableUpdate);
      if (versionEl) {
        versionEl.textContent = "no pending update to apply";
        setTimeout(async () => {
          const state = await readUpdateState();
          paintUpdateButton(state.pendingUpdate, state.availableUpdate);
        }, 3500);
      }
    }
  } catch (err) {
    // sendMessage can throw if the SW just woke up; fall back to direct
    // reload from the popup context.
    try { chrome.runtime.reload(); } catch (_) {}
  }
}

// ── Bridge self-update progress tracker ─────────────────────
// Called after the SW acknowledges an AUTODOM_SELF_UPDATE request, and also
// on popup open when a download is already running in the background.
// Registers a chrome.storage.onChanged listener and immediately applies the
// current state, then reacts to every future storage change until settled.
async function _attachSelfUpdateTracker(btn, versionEl) {
  let settled = false;

  const applyStatus = async (status) => {
    if (!status || settled) return;
    if (status.state === "complete" || status.state === "failed") settled = true;

    if (status.state === "downloading") {
      versionEl.textContent = status.status
        ? `${status.status}  (${status.progress || 0}%)`
        : (status.progress > 0
            ? `downloading via bridge… ${status.progress}%`
            : "downloading update via bridge…");
    } else if (status.state === "complete") {
      try { chrome.storage.onChanged.removeListener(onStorageChange); } catch (_) {}
      // Guard against a stale "complete" entry left over from a previous update.
      if (!isVersionNewerThanCurrent(status.version)) {
        try { chrome.storage.local.remove(SELF_UPDATE_STORAGE_KEY); } catch (_) {}
        _bridgeUpdateInFlight = false;
        btn.disabled = false;
        const { pendingUpdate, availableUpdate } = await readUpdateState();
        paintUpdateButton(pendingUpdate, availableUpdate);
        return;
      }
      btn.textContent = "Reloading…";
      versionEl.textContent = `Updated to v${status.version} — reloading…`;
      // Belt-and-suspenders: SW also triggers reload; first one wins.
      setTimeout(() => { try { chrome.runtime.reload(); } catch (_) {} }, 800);
    } else if (status.state === "failed") {
      try { chrome.storage.onChanged.removeListener(onStorageChange); } catch (_) {}
      _bridgeUpdateInFlight = false;
      btn.disabled = false;
      const { availableUpdate } = await readUpdateState();
      paintUpdateButton(null, availableUpdate);
      showUpdatePolicyNotice(
        availableUpdate?.version || "?",
        status.error || "Update failed — check the bridge logs.",
        "bridge",
      );
    }
  };

  function onStorageChange(changes, area) {
    if (area !== "local" || !changes[SELF_UPDATE_STORAGE_KEY]) return;
    applyStatus(changes[SELF_UPDATE_STORAGE_KEY].newValue);
  }

  try { chrome.storage.onChanged.addListener(onStorageChange); } catch (_) {}

  // Apply current state immediately in case the download already completed
  // (or was already in progress) before we registered the listener.
  const current = await readLocalStorage(SELF_UPDATE_STORAGE_KEY, "self-update status");
  if (current[SELF_UPDATE_STORAGE_KEY]) {
    await applyStatus(current[SELF_UPDATE_STORAGE_KEY]);
  }
}

// Runs Chromium / Firefox's built-in extension update check against the
// configured `update_url`. Browsers throttle this to a few times per hour,
// so failures with status="throttled" are normal and surfaced to the user.
async function _startBridgeSelfUpdate(btn, versionEl) {
  // Held until the tracker settles, so neither entry path can queue a
  // second concurrent download.
  btn.disabled = true;
  btn.classList.remove("spin");
  _bridgeUpdateInFlight = true;
  btn.textContent = "Downloading…";
  versionEl.textContent = "starting download via bridge…";
  let startResult;
  try {
    startResult = await sendRuntimeMessage({ type: "AUTODOM_SELF_UPDATE" });
  } catch (_) {
    startResult = { ok: false, error: "Bridge unavailable" };
  }
  if (!startResult?.ok) {
    _bridgeUpdateInFlight = false;
    btn.disabled = false;
    const { availableUpdate } = await readUpdateState();
    paintUpdateButton(null, availableUpdate);
    showUpdatePolicyNotice(
      availableUpdate?.version || "?",
      startResult?.error ||
        "Bridge not connected — start the MCP bridge, then click Update again.",
      "bridge",
    );
    return false;
  }
  await _attachSelfUpdateTracker(btn, versionEl);
  return true;
}

async function _applyOrExplainDiscoveredUpdate(result) {
  const btn = DOM.checkUpdateBtn;
  const pending = result?.pendingUpdate || null;
  const version =
    pending?.version ||
    result?.details?.version ||
    result?.availableUpdate?.version ||
    "?";
  btn.classList.remove("spin");
  btn.disabled = false;
  if (pending?.version) {
    paintUpdateButton(pending, null);
    await applyPendingUpdate();
    return;
  }

  const unpacked = await isUnpackedInstall();
  paintUpdateButton(
    null,
    result?.availableUpdate || result?.details || { version },
  );

  // Unpacked installs never receive a pending CRX, so waiting for one is
  // pointless — hand straight to the bridge on this first click. The service
  // worker may already have started it automatically; _startBridgeSelfUpdate
  // is idempotent enough that a second SELF_UPDATE just reports the current
  // version as already current.
  if (unpacked) {
    if (result?.bridgeAutoStarted) {
      _bridgeUpdateInFlight = true;
      btn.disabled = true;
      btn.textContent = "Downloading…";
      await _attachSelfUpdateTracker(btn, DOM.appVersion);
      return;
    }
    await _startBridgeSelfUpdate(btn, DOM.appVersion);
    return;
  }

  const latePending = await waitForPendingUpdate();
  if (latePending) {
    paintUpdateButton(latePending, null);
    await applyPendingUpdate();
    return;
  }
  showUpdatePolicyNotice(version, "Chrome did not download a pending CRX");
}

// Where the browser alone updates AutoDOM (Firefox), the worker says so in a note.
function showUpdateNote(note) {
  if (DOM.updateHint) DOM.updateHint.textContent = note;
  if (DOM.periodicUpdateCheckRow) DOM.periodicUpdateCheckRow.style.display = "none";
}

function _updateCheckStatusLabel(result) {
  const status = result?.status || "unknown";
  if (status === "no_update") return "up to date";
  if (status === "throttled") return "rate-limited";
  if (status === "skipped" && result.reason === "not_due") {
    return "checked recently";
  }
  if (status === "unsupported") return "not supported";
  return String(status);
}

async function runUpdateCheck() {
  const btn = DOM.checkUpdateBtn;
  const versionEl = DOM.appVersion;
  if (!btn || !versionEl) return;
  // Disable immediately (before any await) to prevent re-entrant double-clicks.
  if (btn.disabled) return;
  btn.disabled = true;

  // If Chrome has already downloaded the CRX, this click means "apply it now".
  // A manifest-only "found" state still needs a forced runtime update check.
  if (btn.dataset.updateState === "ready") {
    await applyPendingUpdate();
    return;
  }

  // For unpacked (developer) installs Chrome never downloads a pending CRX.
  // Try server-based self-update first; fall back to policy notice if server
  // is not connected or reports an error.
  if (btn.dataset.updateState === "found" && await isUnpackedInstall()) {
    await _startBridgeSelfUpdate(btn, versionEl);
    return;
  }

  const setLabel = (text, ttl = 4000) => {
    versionEl.textContent = text;
    if (ttl > 0) {
      setTimeout(async () => {
        // Re-read pending so the label reverts to the right state if an
        // update was discovered mid-check.
        const { pendingUpdate, availableUpdate } = await readUpdateState();
        paintUpdateButton(pendingUpdate, availableUpdate);
      }, ttl);
    }
  };

  btn.disabled = true;
  btn.classList.add("spin");
  versionEl.textContent = "checking…";

  try {
    const result = await sendRuntimeMessage({
      type: "AUTODOM_CHECK_FOR_UPDATE",
      force: true,
      source: "popup_manual",
    });
    if (result?.error || result?.ok === false || result?.success === false) {
      setLabel(`error: ${(result && result.error) || "check failed"}`.slice(0, 40));
      return;
    }

    if (result?.status === "browser_updates") {
      paintUpdateButton(null, null);
      showUpdateNote(result.note);
      showPopupToast(result.note, "info", 9000);
      return;
    }

    // Pending means Chrome has downloaded the CRX and a reload can apply it.
    // Available means the published manifest is newer, so clicking Update
    // should keep asking Chrome to fetch/install it rather than reloading.
    if (
      result?.pendingUpdate?.version ||
      result?.status === "update_available" ||
      result?.status === "new_release_found"
    ) {
      await _applyOrExplainDiscoveredUpdate(result);
      return;
    }
    setLabel(_updateCheckStatusLabel(result));
  } catch (err) {
    setLabel(`error: ${(err && err.message) || err}`.slice(0, 40));
  } finally {
    btn.classList.remove("spin");
    if (!_bridgeUpdateInFlight) btn.disabled = false;
  }
}

async function requestDueUpdateCheck(source) {
  try {
    const result = await sendRuntimeMessage({
      type: "AUTODOM_CHECK_FOR_UPDATE",
      force: false,
      source,
    });
    if (result?.note) showUpdateNote(result.note);
    if (result?.pendingUpdate || result?.availableUpdate) {
      paintUpdateButton(result.pendingUpdate, result.availableUpdate);
    }
  } catch (err) {
    console.warn(
      "[AutoDOM Popup] Background update check failed:",
      err?.message || err,
    );
  }
}

const ACTIVITY_LOG_KEY = "autodomActivityLogs";
const ACTIVITY_FILTER_KEY = "autodomActivityLogFilter";
const activityStorage = (() => {
  try {
    return chrome.storage.session || chrome.storage.local;
  } catch (_) {
    return chrome.storage.local;
  }
})();
let providerSettings = {
  source: "ide",
  apiKey: "",
  model: "",
  baseUrl: "",
  cliBinary: "",
  cliKind: "claude",
  cliExtraArgs: "",
  cliModel: "",
  enabled: false,
  preset: "custom",
};
const TAB_ACTIVATED_EVENT = "autodom:tab-activated";

// Provider presets — each maps a vendor to the underlying API protocol
// AutoDOM already speaks (openai-compatible / anthropic / ollama) plus
// sensible default base URL and model. Inspired by mostbean-cn/coding-switch.
const PROVIDER_PRESETS = {
  custom: null,
  "openai-official": {
    source: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
  },
  "anthropic-official": {
    source: "anthropic",
    baseUrl: "https://api.anthropic.com",
    model: "claude-3-5-sonnet-latest",
  },
  "ollama-local": {
    source: "ollama",
    baseUrl: "http://localhost:11434",
    model: "llama3.2",
  },
  deepseek: {
    source: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
  },
  zhipu: {
    source: "openai",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4-plus",
  },
  moonshot: {
    source: "openai",
    baseUrl: "https://api.moonshot.cn/v1",
    model: "moonshot-v1-8k",
  },
  qianfan: {
    source: "openai",
    baseUrl: "https://qianfan.baidubce.com/v2",
    model: "ernie-4.0-8k",
  },
  dashscope: {
    source: "openai",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-turbo",
  },
};

// Suppress autosave / preset-reset while we're programmatically applying a preset.
let _suppressFieldEvents = false;

// Per-CLI-kind metadata used to prompt the user to install / configure
// the chosen local CLI binary. Inspired by mostbean-cn/coding-switch's
// CLI-aware provider flow.
const CLI_KIND_INFO = {
  claude: {
    label: "Claude Code CLI",
    binary: "claude",
    npmPackage: "@anthropic-ai/claude-code",
    install: "npm install -g @anthropic-ai/claude-code",
    docsUrl: "https://docs.anthropic.com/en/docs/claude-code/quickstart",
  },
  codex: {
    label: "Codex CLI",
    binary: "codex",
    npmPackage: "@openai/codex",
    install: "npm install -g @openai/codex",
    docsUrl: "https://github.com/openai/codex",
  },
  copilot: {
    label: "GitHub Copilot CLI",
    binary: "copilot",
    npmPackage: "@github/copilot",
    install: "npm install -g @github/copilot",
    docsUrl: "https://docs.github.com/en/copilot/github-copilot-in-the-cli",
    authHint:
      "Run `copilot` once interactively and follow the GitHub device-login prompt to authenticate.",
  },
  gemini: {
    label: "Gemini CLI",
    binary: "gemini",
    npmPackage: "@google/gemini-cli",
    install: "npm install -g @google/gemini-cli",
    docsUrl: "https://github.com/google-gemini/gemini-cli",
    authHint: "Run `gemini` once to sign in with Google, or set GEMINI_API_KEY.",
  },
  custom: {
    label: "Custom CLI",
    binary: "",
    install: "# Install your CLI of choice, then enter its name or absolute path above.",
    docsUrl: "",
  },
};

function getCliKindInfo(kind) {
  return CLI_KIND_INFO[kind] || CLI_KIND_INFO.claude;
}

// ─── Local CLI connection: detect / summary / models / test ──
// Mirrors the pre-push-checker AI Provider page: the bridge scans every
// known CLI (resolved path, version, sign-in state), the CLI dropdown and
// a summary line show the result, and the Model dropdown is filled from
// what the selected CLI reports (built-in list as fallback). Generation
// counters drop stale replies after the user switched CLI.
const CLI_MODEL_CUSTOM = "__custom__";
let cliScanState = { byKind: {}, loaded: false, loading: false, error: "", bridgeOffline: false };
let cliScanGen = 0;
let cliModelState = { kind: "", models: [], source: "", note: "" };
let cliModelGen = 0;

function _selectedCliKind() {
  return DOM.providerCliKind?.value || providerSettings.cliKind || "claude";
}

function _cliBinaryOverride(kind) {
  const bin = (DOM.providerCliBinary?.value || "").trim();
  const def = getCliKindInfo(kind).binary || "";
  return bin && bin !== def ? bin : "";
}

function _readCliModelFromUI() {
  const sel = DOM.providerCliModelSelect;
  if (!sel) return providerSettings.cliModel || "";
  if (sel.value === CLI_MODEL_CUSTOM) return (DOM.providerCliModelCustom?.value || "").trim();
  return sel.value || "";
}

async function scanClis({ force = false } = {}) {
  if (!DOM.providerCliKind) return;
  const gen = ++cliScanGen;
  cliScanState = { ...cliScanState, loading: true, error: "" };
  if (DOM.cliRescanBtn) DOM.cliRescanBtn.disabled = true;
  renderCliSummary();
  const kind = _selectedCliKind();
  const override = _cliBinaryOverride(kind);
  const overrides = override && kind !== "custom" ? { [kind]: override } : {};
  let resp;
  try {
    resp = await sendRuntimeMessage({ type: "SCAN_CLIS", overrides, force });
  } catch (err) {
    resp = { ok: false, error: err?.message || String(err) };
  }
  if (gen !== cliScanGen) return;
  if (DOM.cliRescanBtn) DOM.cliRescanBtn.disabled = false;
  if (resp?.ok && Array.isArray(resp.clis)) {
    const byKind = {};
    for (const c of resp.clis) if (c?.kind) byKind[c.kind] = c;
    cliScanState = { byKind, loaded: true, loading: false, error: "", bridgeOffline: false };
  } else {
    cliScanState = {
      ...cliScanState,
      loading: false,
      error: resp?.error || "CLI detection failed",
      bridgeOffline: !!resp?.bridgeOffline || /not connected/i.test(resp?.error || ""),
    };
  }
  renderCliKindOptions();
  renderCliSummary();
  renderCliPrompt();
  if (cliScanState.loaded && cliModelState.kind !== _selectedCliKind()) loadCliModels(false);
}

// Option labels: "Codex CLI · 0.169.0 ✓" / "Gemini CLI (not installed)".
function renderCliKindOptions() {
  const sel = DOM.providerCliKind;
  if (!sel) return;
  for (const opt of sel.options) {
    const info = getCliKindInfo(opt.value);
    if (opt.value === "custom") continue;
    const r = cliScanState.byKind[opt.value];
    if (!r) {
      opt.textContent = info.label;
      continue;
    }
    if (!r.found) {
      opt.textContent = `${info.label}  (not installed)`;
      continue;
    }
    const ver = String(r.version || "").match(/\d+(?:\.\d+)+/)?.[0] || "";
    const mark = r.auth?.state === "ok" ? " ✓" : r.auth?.state === "missing" ? " · sign in needed" : "";
    opt.textContent = `${info.label}${ver ? ` · ${ver}` : ""}${mark}`;
  }
}

function renderCliSummary() {
  const el = DOM.cliSummary;
  if (!el) return;
  el.textContent = "";
  const kind = _selectedCliKind();
  const dot = () => {
    const d = document.createElement("span");
    d.className = "cli-dot";
    return d;
  };
  const add = (text, cls) => {
    const span = document.createElement("span");
    if (cls) span.className = cls;
    span.textContent = text;
    el.appendChild(span);
    return span;
  };
  if (kind === "custom") {
    el.dataset.state = "unknown";
    el.appendChild(dot());
    add("Custom command — set the binary under Advanced. The prompt is sent on stdin.");
    return;
  }
  if (cliScanState.loading && !cliScanState.byKind[kind]) {
    el.dataset.state = "unknown";
    el.appendChild(dot());
    add("Detecting installed CLIs…");
    return;
  }
  if (cliScanState.error && !cliScanState.byKind[kind]) {
    el.dataset.state = "error";
    el.appendChild(dot());
    add(
      cliScanState.bridgeOffline
        ? "Bridge not connected — connect it to detect CLIs (they run on the bridge host)."
        : `Detection failed: ${cliScanState.error}`,
    );
    return;
  }
  const r = cliScanState.byKind[kind];
  if (!r) {
    el.removeAttribute("data-state");
    return;
  }
  if (!r.found) {
    el.dataset.state = "missing";
    el.appendChild(dot());
    add(`${getCliKindInfo(kind).label} not found. Install it below, or set its path under Advanced.`);
    return;
  }
  const authState = r.auth?.state || "unknown";
  el.dataset.state = authState === "ok" ? "ok" : authState === "missing" ? "missing" : "unknown";
  el.appendChild(dot());
  add(r.path || "", "cli-path");
  if (r.version) add(` · ${String(r.version).slice(0, 60)}`);
  if (r.auth?.text) add(` · ${r.auth.text}`, `cli-auth-${authState}`);
  if (r.warning) add(` · ${r.warning}`, "cli-auth-unknown");
}

function renderCliModelOptions() {
  const sel = DOM.providerCliModelSelect;
  if (!sel) return;
  const current = providerSettings.cliModel || "";
  const models = cliModelState.kind === _selectedCliKind() ? cliModelState.models : [];
  sel.textContent = "";
  const addOpt = (value, label) => {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    sel.appendChild(o);
  };
  addOpt("", "CLI default");
  for (const m of models) addOpt(m, m);
  const isCustom = !!current && !models.includes(current);
  if (isCustom && models.length) addOpt(current, `${current} (custom)`);
  else if (isCustom) addOpt(current, current);
  addOpt(CLI_MODEL_CUSTOM, "Custom…");
  sel.value = current;
  if (DOM.providerCliModelCustom) {
    DOM.providerCliModelCustom.style.display = "none";
    DOM.providerCliModelCustom.value = current;
  }
  if (DOM.cliModelStatus) {
    const kind = _selectedCliKind();
    if (kind === "custom") {
      DOM.cliModelStatus.textContent = "Custom CLIs: pick Custom… and type the model id, or pass it in Extra args.";
    } else if (cliModelState.kind !== kind) {
      DOM.cliModelStatus.textContent = "";
    } else if (cliModelState.loading) {
      DOM.cliModelStatus.textContent = "Loading models…";
    } else if (cliModelState.error) {
      DOM.cliModelStatus.textContent = cliModelState.error;
    } else {
      const n = models.length;
      DOM.cliModelStatus.textContent = n
        ? `${n} model${n === 1 ? "" : "s"} · ${cliModelState.source === "live" ? "reported by the CLI" : "built-in list"}${cliModelState.note ? ` · ${cliModelState.note}` : ""}`
        : "No models reported — pick Custom… to type one.";
    }
  }
}

async function loadCliModels(force) {
  const kind = _selectedCliKind();
  if (kind === "custom") {
    cliModelState = { kind, models: [], source: "", note: "" };
    renderCliModelOptions();
    return;
  }
  const gen = ++cliModelGen;
  cliModelState = { ...cliModelState, kind, loading: true, error: "" };
  if (DOM.cliRefreshModelsBtn) DOM.cliRefreshModelsBtn.disabled = true;
  renderCliModelOptions();
  let resp;
  try {
    resp = await sendRuntimeMessage({
      type: "LIST_CLI_MODELS",
      kind,
      binary: _cliBinaryOverride(kind),
      force: !!force,
    });
  } catch (err) {
    resp = { ok: false, error: err?.message || String(err) };
  }
  if (gen !== cliModelGen || kind !== _selectedCliKind()) return;
  if (DOM.cliRefreshModelsBtn) DOM.cliRefreshModelsBtn.disabled = false;
  cliModelState = resp?.ok
    ? { kind, models: Array.isArray(resp.models) ? resp.models : [], source: resp.source || "", note: resp.note || "", loading: false }
    : {
        kind,
        models: [],
        source: "",
        loading: false,
        error: /not connected/i.test(resp?.error || "")
          ? "Connect the bridge to list models."
          : `Could not list models: ${resp?.error || "unknown error"}`,
      };
  renderCliModelOptions();
}

// Kick off detection the first time the CLI section is shown (and again
// once the bridge connects after an offline attempt).
function ensureCliDetection() {
  const mode = providerSettings.mode || deriveModeFromSource(providerSettings.source || "ide");
  if (mode !== "cli") return;
  if (cliScanState.loading) return;
  if (!cliScanState.loaded || cliScanState.bridgeOffline) {
    if (cliScanState.bridgeOffline && !isConnected) return;
    scanClis();
  }
}

// "Check CLI": re-detect the selected CLI and report it in the status line.
async function checkCliBinary() {
  const kind = _selectedCliKind();
  const info = getCliKindInfo(kind);
  if (kind === "custom" && !(DOM.providerCliBinary?.value || "").trim()) {
    DOM.providerStatus.textContent = "Set the custom CLI binary under Advanced first.";
    if (DOM.cliAdvanced) DOM.cliAdvanced.open = true;
    return;
  }
  if (DOM.checkCliBtn) DOM.checkCliBtn.disabled = true;
  DOM.providerStatus.textContent = `Checking ${info.label}…`;
  try {
    if (kind === "custom") {
      const binary = DOM.providerCliBinary.value.trim();
      const r = await sendRuntimeMessage({ type: "CHECK_CLI_BINARY", binary, kind, force: true });
      DOM.providerStatus.textContent = r?.ok
        ? `✓ ${binary} ready · ${String(r.path || "")} · ${String(r.version || "").split(/\r?\n/)[0].slice(0, 60)}`
        : `✕ ${String(r?.error || "CLI check failed").slice(0, 300)}`;
      addLog(r?.ok ? `CLI ready: ${r.path || binary}` : `CLI check failed: ${r?.error}`, r?.ok ? "success" : "error");
      return;
    }
    await scanClis({ force: true });
    const r = cliScanState.byKind[kind];
    if (!r) {
      DOM.providerStatus.textContent = `✕ ${cliScanState.error || "CLI check failed"}`;
      addLog(`CLI check failed: ${cliScanState.error}`, "error");
    } else if (!r.found) {
      DOM.providerStatus.textContent = `✕ ${info.label} not found — install it below or set its path under Advanced.`;
      addLog(`CLI not found: ${info.binary} · searched ${r.searchPath || "(unknown)"}`, "error");
    } else if (r.auth?.state === "missing") {
      DOM.providerStatus.textContent = `⚠ ${info.label} found but not signed in — ${r.auth.text}`;
      addLog(`CLI ${r.path}: ${r.auth.text}`, "warn");
    } else {
      DOM.providerStatus.textContent = `✓ ${info.label} ready · ${String(r.version || "").slice(0, 60)}`;
      addLog(`CLI ready: ${r.path} (${String(r.version || "").slice(0, 60)})`, "success");
    }
  } catch (err) {
    DOM.providerStatus.textContent = `✕ ${err.message || err}`;
    addLog(`CLI check error: ${err.message || err}`, "error");
  } finally {
    if (DOM.checkCliBtn) DOM.checkCliBtn.disabled = false;
  }
}

// End-to-end test: the bridge runs the CLI with a one-word prompt.
async function testCliConnection() {
  const kind = _selectedCliKind();
  const info = getCliKindInfo(kind);
  const config = {
    cliKind: kind,
    cliBinary: (DOM.providerCliBinary?.value || "").trim() || info.binary || "",
    cliExtraArgs: (DOM.providerCliExtraArgs?.value || "").trim(),
    cliModel: _readCliModelFromUI(),
  };
  if (!config.cliBinary) {
    updateProviderUI("Set the custom CLI binary under Advanced first.");
    if (DOM.cliAdvanced) DOM.cliAdvanced.open = true;
    return;
  }
  DOM.testProviderBtn.disabled = true;
  DOM.providerStatus.removeAttribute("title");
  DOM.providerStatus.textContent = `Testing ${info.label}${config.cliModel ? ` · ${config.cliModel}` : ""}… (runs the CLI once)`;
  try {
    const r = await sendRuntimeMessage({ type: "TEST_CLI", config });
    const secs = r?.elapsedMs ? ` · ${(r.elapsedMs / 1000).toFixed(1)}s` : "";
    if (r?.ok) {
      const reply = String(r.reply || "").replace(/\s+/g, " ").slice(0, 40);
      DOM.providerStatus.textContent = `✓ Connected${r.model ? ` · ${r.model}` : ""} · reply: ${reply || "(empty)"}${secs}`;
      addLog(`CLI test OK (${info.label}${r.model ? `, ${r.model}` : ""})${secs}`, "success");
    } else {
      const full = String(r?.error || "CLI test failed");
      const first = full.split(/\r?\n/).find((l) => l.trim()) || full;
      DOM.providerStatus.textContent = `✕ ${first.slice(0, 200)}${secs}`;
      DOM.providerStatus.title = full;
      addLog(`CLI test failed: ${full.slice(0, 500)}`, "error");
    }
  } catch (err) {
    DOM.providerStatus.textContent = `✕ ${err.message || err}`;
  } finally {
    DOM.testProviderBtn.disabled = false;
  }
}

// ─── Mode <-> source mapping ──────────────────────────────────
// The legacy storage key `aiProviderSource` is the canonical runtime
// config (read by the service worker, chat panel, server, etc.). The
// new `Mode` selector is purely a UI grouping that decides which
// fields the user sees; we always keep `providerSelect` (and therefore
// the persisted `aiProviderSource`) in sync.
const PROVIDER_MODES = ["api", "cli", "ide"];

function deriveModeFromSource(source) {
  if (source === "ide") return "ide";
  if (source === "cli") return "cli";
  return "api"; // openai / anthropic / ollama / openai-compatible
}

let activityLogs = [];
let activityFilter = "all";
let popupToastTimer = null;

function showPopupToast(message, tone = "info", durationMs = 2200) {
  const toast = DOM.popupToast;
  if (!toast) return;
  toast.textContent = message;
  toast.classList.remove(
    "toast-info",
    "toast-success",
    "toast-error",
    "toast-warn",
  );
  toast.classList.add(`toast-${tone}`, "is-visible");
  if (popupToastTimer) clearTimeout(popupToastTimer);
  popupToastTimer = setTimeout(() => {
    toast.classList.remove("is-visible");
    // Clear the text rather than leaving it parked behind opacity: 0.
    // A faded-out toast is still real text — it was landing in
    // select-all copies of the popup long after it had "gone".
    toast.textContent = "";
  }, durationMs);
}

function sendRuntimeMessage(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        let runtimeError = "";
        try {
          runtimeError = chrome.runtime.lastError?.message || "";
        } catch (err) {
          runtimeError = err?.message || String(err);
        }
        if (runtimeError) {
          resolve({ success: false, error: runtimeError });
          return;
        }
        resolve(
          response ?? {
            success: false,
            error: "No response from extension background worker.",
          },
        );
      });
    } catch (err) {
      resolve({
        success: false,
        error: err?.message || String(err) || "Extension background worker unavailable.",
      });
    }
  });
}

// ─── Init ────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", async () => {
  // Embedded mode: when popup.html is rendered inside the chat
  // panel via iframe (?embedded=1), we relax the fixed 360px width
  // so the iframe content reflows with the side panel, and we hide
  // affordances that would conflict with the surrounding chat
  // (e.g. the "Open AI Chat" button that would spawn a second chat).
  try {
    const params = new URLSearchParams(location.search);
    if (params.get("embedded") === "1") {
      document.body.classList.add("embedded");
    }
  } catch (_) {}

  if (DOM.appVersion) {
    DOM.appVersion.textContent = `v${chrome.runtime.getManifest().version}`;
  }

  // Resolve the install kind before the first paint so the "found" state shows
  // bridge guidance rather than managed-policy advice on unpacked loads.
  await isUnpackedInstall();

  if (DOM.checkUpdateBtn) {
    DOM.checkUpdateBtn.addEventListener("click", () => runUpdateCheck());
    // Initial paint: if the service worker has already detected or downloaded
    // an update on a previous popup-less browser session, show the CTA state.
    readUpdateState().then(({ pendingUpdate, availableUpdate }) => {
      paintUpdateButton(pendingUpdate, availableUpdate);
      // If a download was already started by a previous popup session, re-attach
      // the progress tracker so the user sees live progress and the button stays
      // disabled (preventing a duplicate download).
      try {
        chrome.storage.local.get(SELF_UPDATE_STORAGE_KEY, (result) => {
          const status = result?.[SELF_UPDATE_STORAGE_KEY];
          if (!status || status.state !== "downloading") return;
          // Stale entries older than 10 minutes are dead (bridge likely disconnected).
          if (status.startedAt && Date.now() - status.startedAt > 10 * 60 * 1000) {
            try { chrome.storage.local.remove(SELF_UPDATE_STORAGE_KEY); } catch (_) {}
            return;
          }
          const btn = DOM.checkUpdateBtn;
          const versionEl = DOM.appVersion;
          if (!btn || !versionEl) return;
          btn.disabled = true;
          _bridgeUpdateInFlight = true;
          btn.textContent = "Downloading…";
          _attachSelfUpdateTracker(btn, versionEl);
        });
      } catch (_) {}
    });
    // Live updates: react to onUpdateAvailable arriving while the popup
    // is open (e.g. the user opens it just before the browser's scheduled
    // check fires).
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (
          area !== "local" ||
          (!changes.pendingUpdate && !changes[AVAILABLE_UPDATE_STORAGE_KEY])
        ) {
          return;
        }
        readUpdateState().then(({ pendingUpdate, availableUpdate }) => {
          paintUpdateButton(pendingUpdate, availableUpdate);
        });
      });
    } catch (_) {}
    requestDueUpdateCheck("popup_open");
  }

// API keys live in chrome.storage.session (RAM-only). Falls back to local
// on browsers that don't yet expose `session` storage.
const _secretArea = (chrome.storage && chrome.storage.session) || chrome.storage.local;
const _secretAreaName =
  chrome.storage && chrome.storage.session && _secretArea === chrome.storage.session
    ? "session"
    : "local";

  // Load saved port, server path, and provider settings
  const stored = await readLocalStorage([
    "mcpPort",
    "noticeDismissals",
    "configTool",
    AUTO_UPDATE_STORAGE_KEY,
    PERIODIC_UPDATE_CHECKS_STORAGE_KEY,
    "aiProviderSource",
    "aiProviderApiKey",
    "aiProviderModel",
    "aiProviderBaseUrl",
    "aiProviderCliBinary",
    "aiProviderCliKind",
    "aiProviderCliExtraArgs",
    "aiProviderCliModel",
    "aiProviderEnabled",
    "aiProviderPreset",
    "aiProviderMode",
  ], "startup settings");
  const secretStored = await new Promise((resolve) => {
    try {
      _secretArea.get(["aiProviderApiKey"], (r) => resolve(r || {}));
    } catch (_) {
      resolve({});
    }
  });
  // Migrate legacy plaintext key from local → session storage.
  const apiKey = secretStored.aiProviderApiKey || stored.aiProviderApiKey || "";
  if (!secretStored.aiProviderApiKey && stored.aiProviderApiKey) {
    try {
      _secretArea.set({ aiProviderApiKey: apiKey });
      chrome.storage.local.remove("aiProviderApiKey");
    } catch (_) {}
  }
  const port = stored.mcpPort || 9876;
  configPort = Number(port) || 9876;
  noticeDismissals = normalizeDismissals(stored.noticeDismissals);
  const autoUpdate = stored[AUTO_UPDATE_STORAGE_KEY] === true;
  const periodicUpdateChecks =
    stored[PERIODIC_UPDATE_CHECKS_STORAGE_KEY] !== false;

  providerSettings = {
    source: stored.aiProviderSource || "ide",
    apiKey,
    model: stored.aiProviderModel || "",
    baseUrl: stored.aiProviderBaseUrl || "",
    cliBinary: stored.aiProviderCliBinary || "",
    cliKind: stored.aiProviderCliKind || "claude",
    cliExtraArgs: stored.aiProviderCliExtraArgs || "",
    cliModel: stored.aiProviderCliModel || "",
    enabled: stored.aiProviderEnabled === true,
    preset: stored.aiProviderPreset || "custom",
    mode: stored.aiProviderMode || deriveModeFromSource(stored.aiProviderSource || "ide"),
  };

  // One-shot migration: CLI/IDE providers should not persist a model in
  // the shared provider field. A stale value from a previous direct
  // provider can otherwise become an invalid --model flag for local CLIs.
  const _isCliSource =
    providerSettings.source === "cli" || providerSettings.source === "ide";
  if (_isCliSource && providerSettings.model) {
    providerSettings.model = "";
    try {
      chrome.storage.local.set({ aiProviderModel: "" });
    } catch (_) {}
  }

  DOM.portInput.value = port;
  if (DOM.autoUpdateToggle) DOM.autoUpdateToggle.checked = autoUpdate;
  if (DOM.periodicUpdateCheckToggle)
    DOM.periodicUpdateCheckToggle.checked = periodicUpdateChecks;
  if (DOM.providerSelect) DOM.providerSelect.value = providerSettings.source;
  if (DOM.providerApiKey) DOM.providerApiKey.value = providerSettings.apiKey;
  if (DOM.providerModel) DOM.providerModel.value = providerSettings.model;
  if (DOM.providerBaseUrl) DOM.providerBaseUrl.value = providerSettings.baseUrl;
  if (DOM.providerCliBinary)
    DOM.providerCliBinary.value = providerSettings.cliBinary;
  if (DOM.providerCliKind)
    DOM.providerCliKind.value = providerSettings.cliKind || "claude";
  if (DOM.providerCliExtraArgs)
    DOM.providerCliExtraArgs.value = providerSettings.cliExtraArgs;
  renderCliModelOptions();
  if (DOM.providerEnabledToggle)
    DOM.providerEnabledToggle.checked = !!providerSettings.enabled;
  if (DOM.providerPreset)
    DOM.providerPreset.value = providerSettings.preset || "custom";
  if (DOM.providerMode)
    DOM.providerMode.value = providerSettings.mode || "ide";
  updateProviderUI();

  const storedActivity = await activityStorage.get([ACTIVITY_LOG_KEY]);
  activityLogs = Array.isArray(storedActivity[ACTIVITY_LOG_KEY])
    ? storedActivity[ACTIVITY_LOG_KEY]
    : [];

  const storedUiState = await readLocalStorage(
    [ACTIVITY_FILTER_KEY],
    "activity filter",
  );
  activityFilter = storedUiState[ACTIVITY_FILTER_KEY] || "all";
  if (DOM.logFilter) DOM.logFilter.value = activityFilter;
  renderActivityLogs(activityLogs);

  // Load guardrails settings
  const guardrails = await readLocalStorage([
    "rateLimitConfig",
    "confirmBeforeSubmitConfig",
    "isolationEnabled",
  ], "guardrails");
  // Tab-group isolation is on unless the user switched it off.
  if (DOM.tabIsolationToggle)
    DOM.tabIsolationToggle.checked = guardrails.isolationEnabled !== false;
  if (guardrails.rateLimitConfig) {
    if (DOM.rateLimitToggle)
      DOM.rateLimitToggle.checked = !!guardrails.rateLimitConfig.enabled;
    if (DOM.rateLimitMax)
      DOM.rateLimitMax.value =
        guardrails.rateLimitConfig.maxCallsPerDomain || 100;
    if (DOM.rateLimitWindow)
      DOM.rateLimitWindow.value = String(
        guardrails.rateLimitConfig.windowMs || 60000,
      );
    if (DOM.rateLimitSettings)
      DOM.rateLimitSettings.style.display = guardrails.rateLimitConfig.enabled
        ? "block"
        : "none";
  }
  if (guardrails.confirmBeforeSubmitConfig) {
    if (DOM.confirmSubmitToggle)
      DOM.confirmSubmitToggle.checked =
        !!guardrails.confirmBeforeSubmitConfig.enabled;
  }

  // Get active tab info
  refreshTabInfo();

  // Request current status
  const response = await refreshStatus();
  if (response && !response.error) {
    if (response.connected) {
      addLog("Connected to MCP bridge server", "success");
    } else {
      addLog("Not linked to the bridge yet.", "info");
      // The bridge is wanted but down — diagnose it right away.
      bridgeAutoCheck?.();
    }
  } else if (response?.error) {
    addLog(`Background worker unavailable: ${response.error}`, "error");
  }

  // The status word can change without a STATUS_UPDATE (the native helper
  // turning out to be missing, the 30 s "did not start" boundary), so ask
  // again while the popup is open.
  const statusTimer = setInterval(refreshStatus, STATUS_POLL_MS);
  window.addEventListener("pagehide", () => clearInterval(statusTimer));

  // Init tabs
  initTabs();

  // Config tab: install line, tool picker, install state
  initConfigTab(stored.configTool);

  // Update config when port changes
  DOM.portInput.addEventListener("change", async () => {
    const port = parseInt(DOM.portInput.value, 10);
    if (isNaN(port) || port < 1024 || port > 65535) {
      addLog("Invalid port. Must be 1024–65535.", "error");
      return;
    }
    await chrome.storage.local.set({ mcpPort: port });
    configPort = port;
    renderToolSnippet();
    refreshPortMismatchHint();
    addLog(`Connecting to ws://127.0.0.1:${port}...`, "info");
    const response = await sendRuntimeMessage({ type: "START_MCP", port });
    if (!response || !response.success) {
      addLog(response?.error || "Could not connect on that port.", "error");
    }
  });

  DOM.useBrowserBtn.addEventListener("click", async () => {
    DOM.useBrowserBtn.disabled = true;
    const response = await sendRuntimeMessage({ type: "USE_THIS_BROWSER" });
    if (!response?.ok) {
      addLog(
        response?.error || "Could not make this browser the active one.",
        "error",
      );
    }
    await refreshStatus();
  });

  // Port-mismatch guardrail: surfaces the live bridge port when the
  // configured port is unreachable. Service worker writes mcpDetectedPort
  // after a probe; we react by showing a banner with a one-click fix.
  refreshPortMismatchHint();
  if (DOM.portMismatchFixBtn) {
    DOM.portMismatchFixBtn.addEventListener("click", async () => {
      const stored = await readLocalStorage(
        ["mcpDetectedPort"],
        "detected port",
      );
      const detected = Number(stored.mcpDetectedPort);
      if (!Number.isFinite(detected) || detected <= 0) return;
      DOM.portInput.value = String(detected);
      await chrome.storage.local.set({ mcpPort: detected });
      configPort = detected;
      renderToolSnippet();
      addLog(`Switched to detected bridge port ${detected}.`, "info");
      try {
        await sendRuntimeMessage({ type: "START_MCP", port: detected });
      } catch (_) {}
      refreshPortMismatchHint();
    });
  }

  if (DOM.autoUpdateToggle) {
    DOM.autoUpdateToggle.addEventListener("change", async (e) => {
      const enabled = e.target.checked;
      await chrome.storage.local.set({ [AUTO_UPDATE_STORAGE_KEY]: enabled });
      const response = await sendRuntimeMessage({
        type: "AUTODOM_SET_AUTO_UPDATE",
        enabled,
      });
      if (response?.error || response?.ok === false || response?.success === false) {
        addLog(
          `Failed to update auto-update: ${response?.error || "background worker unavailable"}`,
          "error",
        );
        return;
      }
      addLog(
        enabled
          ? "Auto-update enabled. Pending updates will apply automatically."
          : "Auto-update disabled. Updates will wait for manual apply.",
        "info",
      );
    });
  }

  if (DOM.periodicUpdateCheckToggle) {
    DOM.periodicUpdateCheckToggle.addEventListener("change", async (e) => {
      const enabled = e.target.checked;
      await chrome.storage.local.set({
        [PERIODIC_UPDATE_CHECKS_STORAGE_KEY]: enabled,
      });
      const response = await sendRuntimeMessage({
        type: "AUTODOM_SET_PERIODIC_UPDATE_CHECKS",
        enabled,
      });
      if (response?.error || response?.ok === false || response?.success === false) {
        addLog(
          `Failed to update periodic checks: ${response?.error || "background worker unavailable"}`,
          "error",
        );
        return;
      }
      addLog(
        enabled
          ? "Periodic extension update checks enabled."
          : "Periodic extension update checks disabled.",
        "info",
      );
    });
  }

  if (DOM.clearExtensionCacheBtn) {
    let clearCacheConfirmTimer = null;
    let clearCacheConfirming = false;
    const clearCacheDefaultText =
      DOM.clearExtensionCacheBtn.textContent.trim() || "Clear extension cache";
    const resetClearCacheConfirm = () => {
      clearCacheConfirming = false;
      if (clearCacheConfirmTimer) {
        clearTimeout(clearCacheConfirmTimer);
        clearCacheConfirmTimer = null;
      }
      DOM.clearExtensionCacheBtn.classList.remove("confirming");
      DOM.clearExtensionCacheBtn.textContent = clearCacheDefaultText;
    };

    DOM.clearExtensionCacheBtn.addEventListener("click", async () => {
      if (!clearCacheConfirming) {
        clearCacheConfirming = true;
        DOM.clearExtensionCacheBtn.classList.add("confirming");
        DOM.clearExtensionCacheBtn.textContent = "Click again to clear";
        showPopupToast("Click again to clear extension cache.", "warn");
        clearCacheConfirmTimer = setTimeout(resetClearCacheConfirm, 3500);
        return;
      }

      resetClearCacheConfirm();
      DOM.clearExtensionCacheBtn.disabled = true;
      DOM.clearExtensionCacheBtn.textContent = "Clearing...";
      let response;
      try {
        response = await sendRuntimeMessage({
          type: "AUTODOM_CLEAR_EXTENSION_CACHE",
        });
      } catch (err) {
        showPopupToast("Could not clear extension cache.", "error", 3200);
        addLog(
          `Failed to clear extension cache: ${err?.message || err || "background worker unavailable"}`,
          "error",
        );
        return;
      } finally {
        DOM.clearExtensionCacheBtn.disabled = false;
        DOM.clearExtensionCacheBtn.textContent = clearCacheDefaultText;
      }
      if (response?.error || response?.ok === false || response?.success === false) {
        showPopupToast("Could not clear extension cache.", "error", 3200);
        addLog(
          `Failed to clear extension cache: ${response?.error || "background worker unavailable"}`,
          "error",
        );
        return;
      }
      showPopupToast("Extension cache cleared.", "success");
      addLog("Extension cache cleared.", "success");
    });
  }

  if (DOM.copyUpdatePolicyCommandBtn) {
    DOM.copyUpdatePolicyCommandBtn.addEventListener("click", async () => {
      const command =
        DOM.updatePolicyCommand?.textContent || getUpdatePolicyInstallCommand();
      try {
        await navigator.clipboard.writeText(command);
        showPopupToast("Update install command copied.", "success");
        addLog("Copied update policy install command.", "info");
      } catch (err) {
        showPopupToast("Copy failed. Select the command manually.", "warn", 3200);
        addLog(`Update policy command copy failed: ${err?.message || err}`, "warn");
      }
    });
  }

  // Without it to ask for (Firefox), recording needs nothing from the user.
  const asksForTabCapture = chrome.runtime.getManifest().optional_permissions?.includes("tabCapture") === true;
  if (DOM.enableTabRecordingBtn && !asksForTabCapture) DOM.enableTabRecordingBtn.closest("section").hidden = true;
  if (DOM.enableTabRecordingBtn && asksForTabCapture) {
    const recBtnDefaultText =
      DOM.enableTabRecordingBtn.textContent.trim() || "Enable tab recording";
    const refreshTabRecordingPermStatus = () => {
      try {
        chrome.permissions.contains(
          { permissions: ["tabCapture"] },
          (granted) => {
            const ok = granted === true && !chrome.runtime.lastError;
            if (DOM.tabRecordingPermStatus) {
              DOM.tabRecordingPermStatus.textContent = ok
                ? "Granted"
                : "Not granted";
            }
            DOM.enableTabRecordingBtn.disabled = ok;
            DOM.enableTabRecordingBtn.textContent = ok
              ? "Tab recording enabled"
              : recBtnDefaultText;
          },
        );
      } catch (_) {}
    };
    refreshTabRecordingPermStatus();

    // `chrome.permissions.request` must run from a user gesture, which a
    // click handler provides. This grants the optional tabCapture permission
    // without forcing a disable-on-update re-authorization for every install.
    DOM.enableTabRecordingBtn.addEventListener("click", () => {
      try {
        chrome.permissions.request(
          { permissions: ["tabCapture"] },
          (granted) => {
            if (chrome.runtime.lastError) {
              showPopupToast(
                "Could not enable tab recording.",
                "error",
                3200,
              );
              addLog(
                `Tab recording permission request failed: ${chrome.runtime.lastError.message}`,
                "error",
              );
              return;
            }
            if (granted) {
              showPopupToast("Tab recording enabled.", "success");
              addLog("tabCapture permission granted.", "success");
            } else {
              showPopupToast("Tab recording permission denied.", "warn");
              addLog("tabCapture permission denied by user.", "warn");
            }
            refreshTabRecordingPermStatus();
          },
        );
      } catch (err) {
        showPopupToast("Could not enable tab recording.", "error", 3200);
        addLog(
          `Tab recording permission request failed: ${err?.message || err}`,
          "error",
        );
      }
    });
  }

  // Listen for provider and Config tab updates (both local and session areas)
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes.mcpPort) {
      configPort = Number(changes.mcpPort.newValue) || 9876;
      renderToolSnippet();
    }

    if (areaName === "local" && changes.noticeDismissals) {
      noticeDismissals = normalizeDismissals(changes.noticeDismissals.newValue);
      renderNotices();
    }

    if (areaName === "local" && (changes.mcpDetectedPort || changes.mcpPort)) {
      refreshPortMismatchHint();
    }

    if (
      areaName === "local" &&
      changes[AUTO_UPDATE_STORAGE_KEY] &&
      DOM.autoUpdateToggle
    ) {
      DOM.autoUpdateToggle.checked =
        changes[AUTO_UPDATE_STORAGE_KEY].newValue === true;
    }

    if (
      areaName === "local" &&
      changes[PERIODIC_UPDATE_CHECKS_STORAGE_KEY] &&
      DOM.periodicUpdateCheckToggle
    ) {
      DOM.periodicUpdateCheckToggle.checked =
        changes[PERIODIC_UPDATE_CHECKS_STORAGE_KEY].newValue !== false;
    }

    if (changes[ACTIVITY_LOG_KEY]) {
      activityLogs = Array.isArray(changes[ACTIVITY_LOG_KEY].newValue)
        ? changes[ACTIVITY_LOG_KEY].newValue
        : [];
      renderActivityLogs(activityLogs);
    }

    if (changes[ACTIVITY_FILTER_KEY]) {
      activityFilter = changes[ACTIVITY_FILTER_KEY].newValue || "all";
      if (DOM.logFilter) DOM.logFilter.value = activityFilter;
      renderActivityLogs(activityLogs);
    }

    // API key changes arrive on the session area; other settings on local.
    const apiKeyChange =
      areaName === _secretAreaName ? changes.aiProviderApiKey : undefined;
    if (
      changes.aiProviderSource ||
      apiKeyChange ||
      changes.aiProviderModel ||
      changes.aiProviderBaseUrl
    ) {
      providerSettings = {
        ...providerSettings,
        source: changes.aiProviderSource
          ? changes.aiProviderSource.newValue
          : providerSettings.source,
        apiKey: apiKeyChange
          ? apiKeyChange.newValue
          : providerSettings.apiKey,
        model: changes.aiProviderModel
          ? changes.aiProviderModel.newValue
          : providerSettings.model,
        baseUrl: changes.aiProviderBaseUrl
          ? changes.aiProviderBaseUrl.newValue
          : providerSettings.baseUrl,
      };
      // Keep the UI-only mode in sync with whichever source ends up active.
      providerSettings.mode = deriveModeFromSource(providerSettings.source);

      if (DOM.providerSelect)
        DOM.providerSelect.value = providerSettings.source;
      if (DOM.providerMode)
        DOM.providerMode.value = providerSettings.mode;
      if (DOM.providerApiKey)
        DOM.providerApiKey.value = providerSettings.apiKey || "";
      if (DOM.providerModel)
        DOM.providerModel.value = providerSettings.model || "";
      if (DOM.providerBaseUrl)
        DOM.providerBaseUrl.value = providerSettings.baseUrl || "";
      updateProviderUI();
    }
  });

  if (DOM.providerMode) {
    DOM.providerMode.addEventListener("change", () => {
      if (_suppressFieldEvents) return;
      const mode = DOM.providerMode.value || "ide";
      providerSettings.mode = mode;
      // Switching modes resets to a sensible source for that mode and
      // (for API mode) re-applies the current preset so the protocol
      // dropdown stays consistent.
      if (mode === "ide") {
        providerSettings.source = "ide";
        if (DOM.providerSelect) DOM.providerSelect.value = "ide";
        // The Enable Direct Provider checkbox must not stay ticked when
        // we're no longer using a direct provider.
        if (DOM.providerEnabledToggle?.checked) {
          DOM.providerEnabledToggle.checked = false;
          providerSettings.enabled = false;
        }
      } else if (mode === "cli") {
        providerSettings.source = "cli";
        if (DOM.providerSelect) DOM.providerSelect.value = "cli";
        if (DOM.providerEnabledToggle?.checked) {
          DOM.providerEnabledToggle.checked = false;
          providerSettings.enabled = false;
        }
      } else {
        // api mode — re-apply preset to pick a real protocol/baseUrl/model
        const presetKey = DOM.providerPreset?.value || providerSettings.preset || "openai-official";
        if (presetKey === "custom") {
          // Custom + api: surface the protocol picker so the user can
          // disambiguate (it defaults to whatever was last selected, or
          // openai). Don't silently clobber an existing direct setting.
          const existing = DOM.providerSelect?.value;
          const next = existing && existing !== "ide" && existing !== "cli" ? existing : "openai";
          providerSettings.source = next;
          if (DOM.providerSelect) DOM.providerSelect.value = next;
        } else {
          // Non-custom preset: applyPreset writes source + baseUrl + model.
          applyPreset(presetKey);
        }
      }
      try { chrome.storage.local.set({ aiProviderMode: mode }); } catch (_) {}
      updateProviderUI();
      saveProviderSettings({ skipTest: true });
    });
  }

  if (DOM.providerSelect) {
    DOM.providerSelect.addEventListener("change", () => {
      if (_suppressFieldEvents) return;
      providerSettings.source = DOM.providerSelect.value || "ide";
      // Manual change → preset no longer matches.
      _resetPresetIfManualEdit();
      updateProviderUI();
      // Auto-save when provider changes so settings persist immediately
      saveProviderSettings();
    });
  }

  if (DOM.providerPreset) {
    DOM.providerPreset.addEventListener("change", () => {
      applyPreset(DOM.providerPreset.value || "custom");
    });
  }

  // Manual edits to baseUrl / model should drop the preset label to "custom"
  // (otherwise the UI would lie about which preset is active).
  ["providerBaseUrl", "providerModel", "providerApiKey"].forEach((k) => {
    const el = DOM[k];
    if (!el) return;
    el.addEventListener("input", () => {
      if (_suppressFieldEvents) return;
      _resetPresetIfManualEdit();
    });
  });

  if (DOM.saveProviderBtn) {
    DOM.saveProviderBtn.addEventListener("click", () => saveProviderSettings());
  }

  if (DOM.testProviderBtn) {
    DOM.testProviderBtn.addEventListener("click", testProviderConnection);
  }

  // ─── CLI prompt wiring ────────────────────────────────────
  // When the user picks "Local CLI" we render an inline hint with the
  // expected default binary, an install command, and a one-click
  // "Use default" autofill. Triggered on kind/provider change.
  if (DOM.providerCliKind) {
    DOM.providerCliKind.addEventListener("change", () => {
      if (_suppressFieldEvents) return;
      // Auto-fill / replace the binary when the user switches CLI kind.
      // Behaviour:
      //   • If the binary field is empty → fill with the new default.
      //   • If the binary still matches a *different* kind's default
      //     (e.g. user had "claude" and switched to "codex") → swap to
      //     the new default so it actually works.
      //   • Otherwise the user has typed a custom path/binary — leave
      //     it alone so we don't clobber their override.
      const kind = DOM.providerCliKind.value || "claude";
      const info = getCliKindInfo(kind);
      const knownDefaults = Object.values(CLI_KIND_INFO)
        .map((i) => (i.binary || "").trim())
        .filter(Boolean);
      const current = (DOM.providerCliBinary?.value || "").trim();
      if (DOM.providerCliBinary && (!current || knownDefaults.includes(current))) {
        DOM.providerCliBinary.value = info.binary || "";
      }
      // Model ids are per CLI — a codex model is invalid for claude.
      providerSettings.cliModel = "";
      cliModelState = { kind: "", models: [], source: "", note: "" };
      renderCliModelOptions();
      updateProviderUI();
      saveProviderSettings({ skipTest: true });
      renderCliSummary();
      loadCliModels(false);
    });
  }

  if (DOM.providerCliBinary) {
    DOM.providerCliBinary.addEventListener("input", () => {
      if (_suppressFieldEvents) return;
      // Re-render so the prompt hides as soon as the user types a binary.
      renderCliPrompt();
    });
    // A changed binary/path → re-detect it once the user leaves the field.
    DOM.providerCliBinary.addEventListener("change", () => {
      if (_suppressFieldEvents) return;
      saveProviderSettings({ skipTest: true });
      scanClis({ force: true });
    });
  }

  if (DOM.providerCliExtraArgs) {
    DOM.providerCliExtraArgs.addEventListener("change", () => {
      if (_suppressFieldEvents) return;
      saveProviderSettings({ skipTest: true });
    });
  }

  if (DOM.providerCliModelSelect) {
    DOM.providerCliModelSelect.addEventListener("change", () => {
      const v = DOM.providerCliModelSelect.value;
      if (v === CLI_MODEL_CUSTOM) {
        if (DOM.providerCliModelCustom) {
          DOM.providerCliModelCustom.style.display = "";
          DOM.providerCliModelCustom.focus();
        }
        return;
      }
      if (DOM.providerCliModelCustom) DOM.providerCliModelCustom.style.display = "none";
      providerSettings.cliModel = v;
      saveProviderSettings({ skipTest: true });
    });
  }

  if (DOM.providerCliModelCustom) {
    DOM.providerCliModelCustom.addEventListener("change", () => {
      providerSettings.cliModel = DOM.providerCliModelCustom.value.trim();
      saveProviderSettings({ skipTest: true });
      renderCliModelOptions();
    });
  }

  if (DOM.cliRefreshModelsBtn) {
    DOM.cliRefreshModelsBtn.addEventListener("click", () => loadCliModels(true));
  }

  if (DOM.cliRescanBtn) {
    DOM.cliRescanBtn.addEventListener("click", () => scanClis({ force: true }));
  }

  if (DOM.cliPromptUseDefault) {
    DOM.cliPromptUseDefault.addEventListener("click", () => {
      const kind = DOM.providerCliKind?.value || "claude";
      const info = getCliKindInfo(kind);
      if (!info.binary) {
        updateProviderUI(
          "Custom CLI has no default — enter the binary name or absolute path.",
        );
        DOM.providerCliBinary?.focus();
        return;
      }
      if (DOM.providerCliBinary) DOM.providerCliBinary.value = info.binary;
      saveProviderSettings({ skipTest: true });
      // Try a real probe so the user gets immediate feedback.
      checkCliBinary();
    });
  }

  if (DOM.cliPromptInstallBtn) {
    DOM.cliPromptInstallBtn.addEventListener("click", installDefaultCliPackage);
  }

  if (DOM.cliPromptCopyBtn) {
    DOM.cliPromptCopyBtn.addEventListener("click", async () => {
      const kind = DOM.providerCliKind?.value || "claude";
      const info = getCliKindInfo(kind);
      const cmd = info.install || (info.npmPackage ? `npm install -g ${info.npmPackage}` : "");
      if (!cmd) {
        updateProviderUI("No default install command for this CLI — see docs.");
        return;
      }
      try {
        await navigator.clipboard.writeText(cmd);
        updateProviderUI(`✓ Copied: ${cmd}`);
        addLog(`Copied CLI install command: ${cmd}`, "info");
      } catch (err) {
        // Clipboard write can fail in some embedded iframe contexts —
        // surface the command inline so the user can copy it manually.
        updateProviderUI(`Copy failed — run: ${cmd}`);
        addLog(`Clipboard copy failed: ${err?.message || err}`, "warn");
      }
    });
  }

  if (DOM.cliPromptDocsBtn) {
    DOM.cliPromptDocsBtn.addEventListener("click", () => {
      const kind = DOM.providerCliKind?.value || "claude";
      const info = getCliKindInfo(kind);
      if (info.docsUrl) {
        chrome.tabs.create({ url: info.docsUrl });
      }
    });
  }

  if (DOM.checkCliBtn) {
    DOM.checkCliBtn.addEventListener("click", checkCliBinary);
  }

  if (DOM.logFilter) {
    DOM.logFilter.addEventListener("change", async () => {
      activityFilter = DOM.logFilter.value || "all";
      await chrome.storage.local.set({
        [ACTIVITY_FILTER_KEY]: activityFilter,
      });
      renderActivityLogs(activityLogs);
    });
  }

  if (DOM.providerEnabledToggle) {
    DOM.providerEnabledToggle.addEventListener("change", () => {
      // Save provider settings when the toggle changes
      saveProviderSettings();
    });
  }

  initSecurityTab();
  initChatSettingsTab();
  initFeaturesTab();
  initChatAppearanceTab();
  initStickyTabs();
});

// ─── Chat panel appearance (theme + accent colour) ───
// Shared with chat-panel.js via two storage keys:
//   __autodom_chat_theme  : "system" | "dark" | "light"
//   __autodom_chat_accent : CSS colour string, or null/unset = theme default
// chat-panel.js listens to storage.onChanged for both keys, so writes
// here are reflected live in the side panel without a reload.
function initChatAppearanceTab() {
  const THEME_KEY = "__autodom_chat_theme";
  const ACCENT_KEY = "__autodom_chat_accent";
  const themeSelect = document.getElementById("chatThemeSelect");
  const swatchesEl = document.getElementById("chatAccentSwatches");
  const customInput = document.getElementById("chatAccentCustom");
  const resetBtn = document.getElementById("chatAccentReset");
  const applyBtn = document.getElementById("chatAccentApply");
  const statusEl = document.getElementById("chatAccentStatus");
  const previewEl = document.getElementById("chatAccentPreview");
  if (!themeSelect || !swatchesEl || !customInput || !resetBtn || !applyBtn)
    return;

  const swatches = Array.from(swatchesEl.querySelectorAll(".accent-swatch"));

  // The currently *staged* accent (what the user picked but hasn't
  // applied yet). Empty string = "use theme default".
  let pendingAccent = "";
  // The accent currently persisted in storage. We use this to drive
  // the Apply button's enabled state so the user can see whether their
  // selection differs from what's already live in the chat panel.
  let appliedAccent = "";
  let statusTimer = null;

  function updatePreview(value) {
    if (!previewEl) return;
    if (!value) {
      previewEl.classList.add("is-default");
      previewEl.style.removeProperty("--preview-1");
      previewEl.style.removeProperty("--preview-2");
      return;
    }
    previewEl.classList.remove("is-default");
    previewEl.style.setProperty("--preview-1", value);
    previewEl.style.setProperty(
      "--preview-2",
      `color-mix(in oklch, ${value} 78%, white)`,
    );
  }

  function refreshApplyState() {
    const dirty = pendingAccent !== appliedAccent;
    applyBtn.disabled = !dirty;
    applyBtn.classList.toggle("is-dirty", dirty);
  }

  function flashStatus(msg) {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.classList.add("is-visible");
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      statusEl.classList.remove("is-visible");
      statusEl.textContent = "";
    }, 1800);
  }

  function reflectAccentSelection(value, { stageOnly = false } = {}) {
    const v = value || "";
    pendingAccent = v;
    let matched = false;
    swatches.forEach((sw) => {
      const isMatch = (sw.dataset.accent || "") === v;
      sw.setAttribute("aria-checked", isMatch ? "true" : "false");
      if (isMatch) matched = true;
    });
    if (!matched && v) {
      try {
        customInput.value = v;
      } catch (_) {}
    }
    updatePreview(v);
    refreshApplyState();
    if (!stageOnly) {
      // Sync from storage — treat as already-applied.
      appliedAccent = v;
      refreshApplyState();
    }
  }

  // Initial load.
  chrome.storage?.local?.get?.([THEME_KEY, ACCENT_KEY], (items) => {
    const theme = (items && items[THEME_KEY]) || "system";
    const accent = (items && items[ACCENT_KEY]) || "";
    if (["system", "dark", "light"].includes(theme))
      themeSelect.value = theme;
    reflectAccentSelection(accent);
  });

  themeSelect.addEventListener("change", () => {
    chrome.storage?.local?.set?.({ [THEME_KEY]: themeSelect.value });
  });

  swatches.forEach((sw) => {
    sw.addEventListener("click", () => {
      reflectAccentSelection(sw.dataset.accent || "", { stageOnly: true });
    });
  });

  customInput.addEventListener("input", () => {
    reflectAccentSelection(customInput.value || "", { stageOnly: true });
  });

  applyBtn.addEventListener("click", () => {
    const value = pendingAccent;
    if (value) {
      chrome.storage?.local?.set?.({ [ACCENT_KEY]: value }, () => {
        appliedAccent = value;
        refreshApplyState();
        flashStatus("✓ Applied to chat panel");
      });
    } else {
      chrome.storage?.local?.remove?.(ACCENT_KEY, () => {
        appliedAccent = "";
        refreshApplyState();
        flashStatus("✓ Reset to theme default");
      });
    }
  });

  resetBtn.addEventListener("click", () => {
    reflectAccentSelection("", { stageOnly: true });
    chrome.storage?.local?.remove?.(ACCENT_KEY, () => {
      appliedAccent = "";
      refreshApplyState();
      flashStatus("✓ Reset to theme default");
    });
  });

  if (chrome.storage?.onChanged?.addListener) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes[THEME_KEY]) {
        const v = changes[THEME_KEY].newValue || "system";
        if (["system", "dark", "light"].includes(v)) themeSelect.value = v;
      }
      if (changes[ACCENT_KEY]) {
        reflectAccentSelection(changes[ACCENT_KEY].newValue || "");
      }
    });
  }
}

// ─── Chat panel settings (mirrors __autodom_chat_settings used by chat-panel.js) ───
// chat-panel.js owns the storage shape; we only touch the toggle-backed
// fields that map to UI controls here. A storage.onChanged listener
// keeps the popup in sync if the user flips the same toggle from
// another window/tab.
function initChatSettingsTab() {
  const STORAGE_KEY = "__autodom_chat_settings";
  const verboseToggle = document.getElementById("chatVerboseToggle");
  const persistToggle = document.getElementById("chatPersistToggle");
  const completionSoundToggle = document.getElementById(
    "chatCompletionSoundToggle",
  );
  const styleSelect = document.getElementById("chatResponseStyle");
  if (!verboseToggle || !persistToggle || !completionSoundToggle) return;

  function applyToUI(s) {
    if (!s || typeof s !== "object") return;
    if (typeof s.verboseLogs === "boolean")
      verboseToggle.checked = s.verboseLogs;
    if (typeof s.persistAcrossSessions === "boolean")
      persistToggle.checked = s.persistAcrossSessions;
    if (typeof s.completionSound === "boolean")
      completionSoundToggle.checked = s.completionSound;
    if (styleSelect && typeof s.responseStyle === "string" &&
        ["concise", "jetbrains", "chatbar"].includes(s.responseStyle)) {
      styleSelect.value = s.responseStyle;
    }
  }

  // Initial load — defaults match chat-panel.js (verboseLogs:true,
  // persistAcrossSessions:false, completionSound:true,
  // responseStyle:"concise") so first-time
  // users see the same state regardless of which surface they look at.
  chrome.storage?.local?.get?.([STORAGE_KEY], (items) => {
    const s = (items && items[STORAGE_KEY]) || {
      verboseLogs: true,
      persistAcrossSessions: false,
      completionSound: true,
      responseStyle: "concise",
    };
    applyToUI({
      verboseLogs:
        typeof s.verboseLogs === "boolean" ? s.verboseLogs : true,
      persistAcrossSessions:
        typeof s.persistAcrossSessions === "boolean"
          ? s.persistAcrossSessions
          : false,
      completionSound:
        typeof s.completionSound === "boolean"
          ? s.completionSound
          : true,
      responseStyle:
        typeof s.responseStyle === "string" ? s.responseStyle : "concise",
    });
  });

  function persistField(field, value) {
    chrome.storage?.local?.get?.([STORAGE_KEY], (items) => {
      const cur = (items && items[STORAGE_KEY]) || {};
      const next = { ...cur, [field]: value };
      chrome.storage.local.set({ [STORAGE_KEY]: next });
    });
  }

  verboseToggle.addEventListener("change", () => {
    persistField("verboseLogs", !!verboseToggle.checked);
  });
  persistToggle.addEventListener("change", () => {
    persistField("persistAcrossSessions", !!persistToggle.checked);
  });
  completionSoundToggle.addEventListener("change", () => {
    persistField("completionSound", !!completionSoundToggle.checked);
  });
  if (styleSelect) {
    styleSelect.addEventListener("change", () => {
      const v = styleSelect.value;
      if (["concise", "jetbrains", "chatbar"].includes(v)) {
        persistField("responseStyle", v);
      }
    });
  }

  if (chrome.storage?.onChanged?.addListener) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes[STORAGE_KEY]) return;
      applyToUI(changes[STORAGE_KEY].newValue);
    });
  }
}

// ─── Features tab (autodom.features via background/feature-flags.js) ───
// Same persistField shape as the Chat tab, but every write goes through
// AutoDOMFeatures.set() so values are clamped / validated in one place.
// Consumers (SW, workflow engine, content scripts) pick changes up through
// chrome.storage.onChanged, so nothing here needs to message them.
function initFeaturesTab() {
  const F = globalThis.AutoDOMFeatures;
  if (!F || !document.getElementById("tab-features")) return;

  // element id → [flag, kind]
  const FIELDS = {
    featVisionHeal: ["visionHeal", "select"],
    featDefaultRunMode: ["defaultRunMode", "select"],
    featUndoTracking: ["undoTracking", "bool"],
    featParallelConcurrency: ["parallelConcurrency", "number"],
    featRunHistoryLimit: ["runHistoryLimit", "number"],
    featOverlaySessionBorder: ["overlaySessionBorder", "bool"],
    featOverlayTakeoverPill: ["overlayTakeoverPill", "bool"],
    featOverlayVisionMarks: ["overlayVisionMarks", "bool"],
    featOverlayAutomationRunning: ["overlayAutomationRunning", "bool"],
    featOverlayActionLabels: ["overlayActionLabels", "bool"],
    featOverlayRecordingIndicator: ["overlayRecordingIndicator", "bool"],
    featToolbarShowTabRecord: ["toolbarShowTabRecord", "bool"],
    featToolbarShowDescribeImages: ["toolbarShowDescribeImages", "bool"],
    featPerfMode: ["perfMode", "select"],
    featToolLanes: ["toolLanes", "bool"],
    featDialogWatch: ["dialogWatch", "select"],
    featStepCapture: ["stepCapture", "select"],
    featStepCaptureWidth: ["stepCaptureWidth", "number"],
    featStepCaptureQuality: ["stepCaptureQuality", "number"],
    featStepCaptureMax: ["stepCaptureMax", "number"],
    featCompactSnapshotsDefault: ["compactSnapshotsDefault", "bool"],
    featWebmcp: ["webmcp", "bool"],
  };

  function applyToUI(flags) {
    const s = F.normalize(flags);
    for (const [id, [key, kind]] of Object.entries(FIELDS)) {
      const el = document.getElementById(id);
      if (!el) continue;
      // Don't clobber a number the user is still typing.
      if (kind === "number" && document.activeElement === el) continue;
      if (kind === "bool") el.checked = !!s[key];
      else el.value = String(s[key]);
    }
  }

  async function persistField(key, value) {
    try {
      applyToUI(await F.set({ [key]: value }));
    } catch (err) {
      showPopupToast("Could not save setting.", "error", 3200);
    }
  }

  for (const [id, [key, kind]] of Object.entries(FIELDS)) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.addEventListener("change", () => {
      if (kind === "bool") persistField(key, !!el.checked);
      else if (kind === "number") persistField(key, Number(el.value));
      else persistField(key, el.value);
    });
  }

  F.get().then(applyToUI).catch(() => applyToUI(F.DEFAULTS));

  if (chrome.storage?.onChanged?.addListener) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes[F.KEY]) return;
      applyToUI(changes[F.KEY].newValue);
    });
  }

  initStorageSection();
}

function formatStorageBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "unavailable";
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

// ─── Storage & cache (Features tab) ──────────────────────────
// Usage: AUTODOM_STORAGE_USAGE → { ok, local: { totalBytes, groups: {
//   runs, workflows, audit, logs, chat, other } }, server: { ok, bytes } | null }
// Clear: AUTODOM_CLEAR_STORAGE { scopes } → { ok, freedBytes,
//   results: { [scope]: { ok, error? } } }
// Both handlers live in the service worker; a missing/failed reply renders
// as "unavailable" rather than an error loop.
function initStorageSection() {
  const totalEl = document.getElementById("storageUsageTotal");
  const groupsEl = document.getElementById("storageUsageGroups");
  const serverEl = document.getElementById("storageUsageServer");
  const resultEl = document.getElementById("storageResult");
  const refreshBtn = document.getElementById("storageRefreshBtn");
  if (!totalEl || !groupsEl || !serverEl) return;

  const GROUP_LABELS = {
    runs: "Run history",
    workflows: "Saved workflows",
    audit: "Audit log",
    logs: "Logs",
    chat: "Chat",
    other: "Other",
  };
  const SCOPE_LABELS = {
    runs: "run history",
    audit: "audit log",
    logs: "logs",
    cache: "cache",
    drafts: "drafts",
    temp: "step snapshots",
    server: "server",
  };
  const tempEl = document.getElementById("storageTempBytes");

  let usageSeq = 0;
  async function refreshUsage() {
    const seq = ++usageSeq;
    totalEl.textContent = "…";
    serverEl.textContent = "…";
    const res = await sendRuntimeMessage({ type: "AUTODOM_STORAGE_USAGE" });
    if (seq !== usageSeq) return;
    groupsEl.textContent = "";
    const local = res && res.ok !== false && res.local;
    if (!local || !Number.isFinite(Number(local.totalBytes))) {
      totalEl.textContent = "unavailable";
    } else {
      totalEl.textContent = formatStorageBytes(local.totalBytes);
      const groups = local.groups && typeof local.groups === "object" ? local.groups : {};
      for (const key of Object.keys(GROUP_LABELS)) {
        if (!Number.isFinite(Number(groups[key]))) continue;
        const li = document.createElement("li");
        const name = document.createElement("span");
        name.textContent = GROUP_LABELS[key];
        const value = document.createElement("span");
        value.className = "storage-usage-value";
        value.textContent = formatStorageBytes(groups[key]);
        li.append(name, value);
        groupsEl.appendChild(li);
      }
    }
    const server = res && res.ok !== false ? res.server : null;
    // Step snapshots live in the server's temp folder, counted in its usage.
    if (tempEl) {
      const steps = server && server.ok ? Number(server.breakdown?.steps) : NaN;
      tempEl.textContent = Number.isFinite(steps) ? `· ${formatStorageBytes(steps)}` : "";
    }
    if (server && server.ok && Number.isFinite(Number(server.bytes))) {
      serverEl.textContent = formatStorageBytes(server.bytes);
    } else {
      serverEl.textContent = server === null && res && res.ok !== false
        ? "not connected"
        : "unavailable";
    }
  }

  function showResult(text, tone) {
    if (!resultEl) return;
    resultEl.textContent = text;
    resultEl.classList.toggle("is-ok", tone === "ok");
    resultEl.classList.toggle("is-error", tone === "error");
  }

  async function runClear(btn, scopes) {
    const label = btn.dataset.label;
    btn.disabled = true;
    btn.textContent = "Clearing…";
    showResult("", null);
    let res;
    try {
      res = await sendRuntimeMessage({ type: "AUTODOM_CLEAR_STORAGE", scopes });
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
    const results = (res && res.results && typeof res.results === "object") ? res.results : {};
    const failed = scopes.filter((s) => results[s] && results[s].ok === false);
    if (!res || res.success === false || (res.ok === false && !failed.length)) {
      showResult(`Could not clear: ${(res && res.error) || "no response from background worker"}`, "error");
    } else if (failed.length) {
      const detail = failed
        .map((s) => `${SCOPE_LABELS[s] || s}${results[s].error ? ` (${results[s].error})` : ""}`)
        .join(", ");
      const freed = Number(res.freedBytes) > 0 ? `Freed ${formatStorageBytes(res.freedBytes)}. ` : "";
      showResult(`${freed}Failed: ${detail}`, "error");
    } else {
      const freed = Number(res.freedBytes);
      showResult(
        Number.isFinite(freed) && freed > 0 ? `Freed ${formatStorageBytes(freed)}` : "Cleared — nothing to free",
        "ok",
      );
    }
    refreshUsage();
  }

  // Two-click armed confirm, same as the extension-cache button: the first
  // click arms for 3 s, the second runs it. Arming one disarms the rest.
  const armed = new Map(); // btn → timer
  function disarm(btn) {
    const t = armed.get(btn);
    if (t) clearTimeout(t);
    armed.delete(btn);
    btn.classList.remove("confirming");
    btn.textContent = btn.dataset.label;
    btn.removeAttribute("aria-live");
  }
  document.querySelectorAll("#tab-features .storage-clear-btn").forEach((btn) => {
    btn.dataset.label = btn.textContent.trim();
    const scopes = String(btn.dataset.scopes || "").split(",").map((s) => s.trim()).filter(Boolean);
    btn.addEventListener("click", () => {
      if (!scopes.length || btn.disabled) return;
      if (!armed.has(btn)) {
        for (const other of [...armed.keys()]) disarm(other);
        btn.classList.add("confirming");
        btn.setAttribute("aria-live", "polite");
        btn.textContent = "Click again to confirm";
        armed.set(btn, setTimeout(() => disarm(btn), 3000));
        return;
      }
      disarm(btn);
      runClear(btn, scopes);
    });
  });

  refreshBtn?.addEventListener("click", () => refreshUsage());
  document.addEventListener(TAB_ACTIVATED_EVENT, (event) => {
    if (event?.detail?.tab === "features") refreshUsage();
  });
  if (document.getElementById("tab-features")?.classList.contains("active")) refreshUsage();
}

// ─── Sticky Tab Restriction ──────────────────────────────────
function initStickyTabs() {
  const toggle = document.getElementById("stickyTabToggle");
  const listEl = document.getElementById("stickyTabList");
  const statusEl = document.getElementById("stickyTabStatus");
  const stickCurrentBtn = document.getElementById("stickyCurrentTabBtn");
  if (!toggle || !listEl || !statusEl || !stickCurrentBtn) return;

  let currentStickyIds = new Set();

  function updateStatus() {
    if (currentStickyIds.size === 0) {
      statusEl.textContent = "No restriction — extension operates on any tab.";
      toggle.checked = false;
      listEl.style.display = "none";
    } else {
      statusEl.textContent = `Locked to ${currentStickyIds.size} tab(s).`;
      toggle.checked = true;
      listEl.style.display = "";
    }
  }

  function sendStickyIds(ids) {
    chrome.runtime.sendMessage(
      { type: "SET_STICKY_TABS", tabIds: [...ids] },
      () => {},
    );
  }

  async function renderTabList() {
    let tabs = [];
    try {
      tabs = await chrome.tabs.query({ currentWindow: true });
    } catch (_) {}
    listEl.innerHTML = "";
    tabs.forEach((tab) => {
      const row = document.createElement("label");
      row.className = "checkbox-row";
      row.style.cssText = "padding:2px 0;font-size:12px;gap:6px";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = tab.id;
      cb.checked = currentStickyIds.has(tab.id);
      const title = tab.title
        ? tab.title.length > 40 ? tab.title.slice(0, 38) + "…" : tab.title
        : "(Untitled)";
      const span = document.createElement("span");
      span.textContent = title;
      span.title = tab.url || "";
      cb.addEventListener("change", () => {
        if (cb.checked) {
          currentStickyIds.add(tab.id);
        } else {
          currentStickyIds.delete(tab.id);
        }
        sendStickyIds(currentStickyIds);
        updateStatus();
      });
      row.appendChild(cb);
      row.appendChild(span);
      listEl.appendChild(row);
    });
  }

  // Load current state from service worker
  chrome.runtime.sendMessage({ type: "GET_STICKY_TABS" }, (res) => {
    if (res && Array.isArray(res.tabIds)) {
      currentStickyIds = new Set(res.tabIds);
    }
    updateStatus();
    if (currentStickyIds.size > 0) renderTabList();
  });

  // Toggle on/off
  toggle.addEventListener("change", async () => {
    if (toggle.checked) {
      await renderTabList();
      listEl.style.display = "";
      statusEl.textContent = "Select tabs below to lock the extension to them.";
    } else {
      currentStickyIds = new Set();
      sendStickyIds(currentStickyIds);
      listEl.style.display = "none";
      updateStatus();
    }
  });

  // "Stick current tab" quick button
  stickCurrentBtn.addEventListener("click", async () => {
    try {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!active) return;
      currentStickyIds = new Set([active.id]);
      sendStickyIds(currentStickyIds);
      await renderTabList();
      updateStatus();
    } catch (_) {}
  });

  // Refresh list when popup's tab list changes
  document.getElementById("refreshTabsBtn")?.addEventListener("click", () => {
    if (toggle.checked) renderTabList();
  });
}

// ─── Tab Switching ───────────────────────────────────────────
function initTabs() {
  $$(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      activateTab(tab.dataset.tab);
    });
  });

  // Copy buttons: data-copy names the element whose text is copied.
  $$(".copy-btn[data-copy]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const el = document.getElementById(btn.dataset.copy);
      if (el) copyText(el.textContent.trim(), btn);
    });
  });
}

// Copies text and flashes the button. Shared by the data-copy buttons and the
// Copy buttons the notice area draws.
async function copyText(text, btn) {
  let success = false;

  try {
    // Try modern API first
    await navigator.clipboard.writeText(text);
    success = true;
  } catch (err) {
    // Fallback to legacy execCommand (reliable in extension popups)
    try {
      const textArea = document.createElement("textarea");
      textArea.value = text;
      // Avoid scrolling to bottom
      textArea.style.top = "0";
      textArea.style.left = "0";
      textArea.style.position = "fixed";
      document.body.appendChild(textArea);
      textArea.focus();
      textArea.select();
      success = document.execCommand("copy");
      document.body.removeChild(textArea);
    } catch (_) {}
  }

  if (success) {
    btn.classList.add("copied");
    setTimeout(() => btn.classList.remove("copied"), 1500);
  } else {
    addLog("Failed to copy text", "error");
  }
}

function activateTab(tabName) {
  if (!tabName) return false;

  let activated = false;
  $$(".tab").forEach((tab) => {
    const isActive = tab.dataset.tab === tabName;
    tab.classList.toggle("active", isActive);
    activated = activated || isActive;
  });
  $$(".tab-content").forEach((content) => {
    content.classList.toggle("active", content.id === `tab-${tabName}`);
  });

  if (activated) {
    document.dispatchEvent(
      new CustomEvent(TAB_ACTIVATED_EVENT, {
        detail: { tab: tabName },
      }),
    );
  }

  return activated;
}

// ─── Port-Mismatch Hint ──────────────────────────────────────
// Service worker writes mcpDetectedPort after a probe finds a live
// bridge on a port other than the one the user configured. Reflect
// that into the popup so the user gets a one-click way to fix it
// instead of staring at a generic "connection refused" status.
async function refreshPortMismatchHint() {
  if (!DOM.portMismatchHint) return;
  try {
    const stored = await readLocalStorage([
      "mcpPort",
      "mcpDetectedPort",
    ], "port mismatch");
    const configured = Number(stored.mcpPort) || 9876;
    const detected = Number(stored.mcpDetectedPort);
    const showBanner =
      Number.isFinite(detected) &&
      detected > 0 &&
      detected !== configured;
    if (showBanner) {
      DOM.portMismatchText.textContent =
        `Bridge detected on port ${detected}, but extension is set to ${configured}.`;
      DOM.portMismatchHint.style.display = "block";
    } else {
      DOM.portMismatchHint.style.display = "none";
    }
  } catch (_) {
    DOM.portMismatchHint.style.display = "none";
  }
}

// ─── Notices ─────────────────────────────────────────────────
// The notice area above every tab. Which notices exist, their words and their
// buttons all come from AutoDOMNotices.notices(); this only draws them and
// stores the person's dismissals (chrome.storage.local.noticeDismissals).
const NOTICE_ACTION_LABELS = {
  "show-how": "Show me how",
  "remind-later": "Remind me later",
  never: "Don't show again",
  dismiss: "Dismiss",
  "how-to-switch": "How to switch",
};
let _noticeSignature = null;

function normalizeDismissals(raw) {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

function currentNotices() {
  try {
    const list = globalThis.AutoDOMNotices?.notices({
      status: latestStatus,
      dismissed: noticeDismissals,
      now: Date.now(),
      platform: detectPlatform(),
    });
    return Array.isArray(list) ? list : [];
  } catch (_) {
    return [];
  }
}

// Redraws only when the list changed, so the 2 s status poll does not steal
// focus from a button or reset a Copy button's "copied" flash.
function renderNotices() {
  const area = DOM.noticeArea;
  if (!area) return;
  try {
    const list = currentNotices();
    const signature = JSON.stringify(list);
    if (signature === _noticeSignature) return;
    _noticeSignature = signature;
    area.textContent = "";
    list.forEach((notice, index) => area.append(buildNotice(notice, index === 0)));
  } catch (err) {
    console.warn("[AutoDOM Popup] notice render failed:", err?.message || err);
  }
}

function buildNotice(notice, isFirst) {
  const card = document.createElement("div");
  card.className = `notice ${notice.tone === "warn" ? "notice-warn" : "notice-info"}`;
  if (!isFirst) card.classList.add("notice-more");
  card.dataset.notice = String(notice.id);

  const title = document.createElement("p");
  title.className = "notice-title";
  title.textContent = notice.title || "";
  card.append(title);

  if (notice.detail) {
    const detail = document.createElement("p");
    detail.className = "notice-detail";
    detail.textContent = notice.detail;
    card.append(detail);
  }

  if (notice.command) {
    const row = document.createElement("div");
    row.className = "notice-command";
    const code = document.createElement("code");
    code.textContent = notice.command;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "copy-btn";
    copy.title = "Copy command";
    copy.textContent = "Copy";
    copy.addEventListener("click", () => copyText(notice.command, copy));
    row.append(code, copy);
    card.append(row);
  }

  const actions = (Array.isArray(notice.actions) ? notice.actions : []).filter(
    (id) => Object.prototype.hasOwnProperty.call(NOTICE_ACTION_LABELS, id),
  );
  if (actions.length) {
    const bar = document.createElement("div");
    bar.className = "notice-actions";
    for (const id of actions) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "secondary-btn compact-btn";
      btn.dataset.action = id;
      btn.textContent = NOTICE_ACTION_LABELS[id];
      btn.addEventListener("click", () => onNoticeAction(id));
      bar.append(btn);
    }
    card.append(bar);
  }
  return card;
}

function onNoticeAction(action) {
  switch (action) {
    case "show-how":
    case "how-to-switch":
      showMoveSection();
      break;
    case "remind-later":
      dismissNotice("migrate", {
        until: Date.now() + globalThis.AutoDOMNotices.REMIND_LATER_MS,
      });
      break;
    case "never":
      dismissNotice("migrate", { forever: true });
      break;
    case "dismiss":
      dismissNotice("elsewhere", { version: latestStatus?.extensionVersion });
      break;
  }
}

// Hides the notice at once, then stores the dismissal.
function dismissNotice(key, value) {
  noticeDismissals = { ...noticeDismissals, [key]: value };
  renderNotices();
  try {
    Promise.resolve(
      chrome.storage.local.set({ noticeDismissals }),
    ).catch(() => {});
  } catch (_) {}
}

// Opens the Config tab with "Move to the npm install" expanded.
function showMoveSection() {
  activateTab("config");
  const details = DOM.moveDetails;
  if (!details) return;
  details.open = true;
  const summary = details.querySelector("summary");
  if (summary) summary.focus();
  if (details.scrollIntoView) details.scrollIntoView({ block: "start" });
}

// ─── Config tab ──────────────────────────────────────────────
const DEFAULT_EXTENSION_DIR = "~/AutoDOM/extension";
const SNIPPET_KIND_LABEL = {
  cli: "Command",
  json: "JSON",
  toml: "TOML",
  steps: "Steps",
};

function detectPlatform() {
  const raw = String(
    navigator.userAgentData?.platform || navigator.platform || "",
  ).toLowerCase();
  if (raw.includes("mac")) return "mac";
  if (raw.includes("win")) return "win";
  return "linux";
}

function initConfigTab(storedTool) {
  // Two lines on Windows (PowerShell 5.1 rejects `&&`); Copy copies what is shown.
  const installLine =
    globalThis.AutoDOMNotices?.installLine?.(detectPlatform()) || "";
  if (DOM.installLine) DOM.installLine.textContent = installLine;
  if (DOM.moveInstallLine) DOM.moveInstallLine.textContent = installLine;

  const tools = globalThis.AutoDOMSnippets?.TOOLS || [];
  if (DOM.toolSelect && tools.length) {
    DOM.toolSelect.textContent = "";
    for (const tool of tools) {
      const option = document.createElement("option");
      option.value = tool.id;
      option.textContent = tool.name;
      DOM.toolSelect.append(option);
    }
    configTool = tools.some((t) => t.id === storedTool)
      ? storedTool
      : tools[0].id;
    DOM.toolSelect.value = configTool;
    DOM.toolSelect.addEventListener("change", () => {
      configTool = DOM.toolSelect.value;
      try {
        Promise.resolve(chrome.storage.local.set({ configTool })).catch(
          () => {},
        );
      } catch (_) {}
      renderToolSnippet();
    });
  }
  renderToolSnippet();

  renderInstallInfo();
  refreshInstallInfo();
  document.addEventListener(TAB_ACTIVATED_EVENT, (event) => {
    if (event.detail?.tab === "config") refreshInstallInfo();
  });
}

function renderToolSnippet() {
  if (!DOM.toolSnippet) return;
  let snippet = null;
  try {
    snippet = configTool
      ? globalThis.AutoDOMSnippets?.snippetFor(configTool, {
          platform: detectPlatform(),
          port: configPort,
        })
      : null;
  } catch (_) {
    snippet = null;
  }
  DOM.toolWhere.textContent = snippet ? snippet.where : "";
  DOM.toolSnippet.textContent = snippet ? snippet.text : "";
  DOM.toolSnippetLabel.textContent =
    (snippet && SNIPPET_KIND_LABEL[snippet.kind]) || "Snippet";
}

async function refreshInstallInfo() {
  const response = await sendRuntimeMessage({ type: "GET_INSTALL_INFO" });
  installInfo = response && typeof response === "object" ? response : {};
  renderInstallInfo();
}

function renderInstallInfo() {
  const helper = installInfo?.helper;
  if (DOM.installState && installInfo) {
    const ok = !!helper && helper.ok === true;
    let text = "Not installed yet";
    if (ok) {
      text = "✓ Installed";
      if (typeof helper.version === "string" && helper.version) {
        text += ` — v${helper.version}`;
      }
      if (typeof helper.launcherVersion === "string" && helper.launcherVersion) {
        text += ` (launcher v${helper.launcherVersion})`;
      }
    }
    DOM.installState.textContent = text;
    DOM.installState.classList.toggle("is-installed", ok);
  }
  if (DOM.extensionDirPath) {
    const dir = installInfo?.appExtensionDir;
    DOM.extensionDirPath.textContent =
      typeof dir === "string" && dir ? dir : DEFAULT_EXTENSION_DIR;
  }
}

// ─── Event Listeners ─────────────────────────────────────────
DOM.actionBtn.addEventListener("click", () => {
  activateTab("config");
});

// ─── AI Chat Button ──────────────────────────────────────────
// Opens the AI chat panel on the active tab. Only works when MCP is connected.
//
// "NEW" badge logic — bump this key when shipping a wave of features you
// want current users to rediscover. We persist the *seen* version so the
// badge re-appears whenever AI_CHAT_NEW_VERSION bumps, even for long-time
// users.
const AI_CHAT_NEW_VERSION = "2.0.0";
(function _initAiChatNewBadge() {
  const badge = document.getElementById("aiChatNewBadge");
  if (!badge) return;
  try {
    chrome.storage.local.get(["aiChatNewSeenVersion"], (items) => {
      if (chrome.runtime.lastError) {
        console.warn(
          "[AutoDOM Popup] AI chat badge storage read failed:",
          chrome.runtime.lastError.message,
        );
        return;
      }
      const seen = items && items.aiChatNewSeenVersion;
      if (seen === AI_CHAT_NEW_VERSION) {
        badge.setAttribute("hidden", "");
      }
    });
  } catch (_) {}
})();
DOM.aiChatBtn.addEventListener("click", async () => {
  // Dismiss the "NEW" badge — user has acknowledged the new features.
  const _badge = document.getElementById("aiChatNewBadge");
  if (_badge && !_badge.hasAttribute("hidden")) {
    _badge.setAttribute("hidden", "");
    try {
      chrome.storage.local.set({ aiChatNewSeenVersion: AI_CHAT_NEW_VERSION });
    } catch (_) {}
  }
  // Always send the toggle request — the service worker and content script
  // will handle connection state. Slash commands work even without MCP bridge.
  // This avoids blocking on stale popup-local isConnected state.
  const response = await sendRuntimeMessage({ type: "TOGGLE_CHAT_PANEL" });
  if (response && response.success) {
    if (response.mcpActive) {
      addLog("AI Chat panel toggled on active tab", "success");
    } else {
      addLog(
        "AI Chat opened (MCP offline — slash commands still work)",
        "info",
      );
    }
    // Close the popup so user can interact with the chat panel
    window.close();
  } else {
    addLog(response?.error || "Failed to toggle AI Chat", "error");
  }
});

async function saveProviderSettings(opts) {
  const { skipTest = false } = opts || {};
  const source = DOM.providerSelect?.value || "ide";
  const isCliLike = source === "cli" || source === "ide";

  providerSettings = {
    source,
    apiKey: DOM.providerApiKey?.value?.trim() || "",
    model: isCliLike ? "" : DOM.providerModel?.value?.trim() || "",
    baseUrl: DOM.providerBaseUrl?.value?.trim() || "",
    cliBinary: DOM.providerCliBinary?.value?.trim() || "",
    cliKind: DOM.providerCliKind?.value || "claude",
    cliExtraArgs: DOM.providerCliExtraArgs?.value?.trim() || "",
    cliModel: _readCliModelFromUI(),
    enabled: !!DOM.providerEnabledToggle?.checked,
    preset: DOM.providerPreset?.value || "custom",
    mode: providerSettings.mode,
  };
  // Blank binary = auto-detect: store the kind's default name; the bridge
  // resolves it to an absolute path via the login-shell PATH.
  if (!providerSettings.cliBinary && providerSettings.cliKind !== "custom") {
    providerSettings.cliBinary = getCliKindInfo(providerSettings.cliKind).binary || "";
  }
  if (providerSettings.source === "ollama") {
    providerSettings.baseUrl = _normalizeOllamaBaseUrl(providerSettings.baseUrl);
    if (DOM.providerBaseUrl) DOM.providerBaseUrl.value = providerSettings.baseUrl;
  }

  // ── Pre-activation gating ─────────────────────────────────
  // If the user wants to enable a direct (network) provider, run a
  // connection test first. On failure, persist settings but flip
  // `enabled` off so the chat panel falls back to IDE / safe mode.
  // Inspired by coding-switch's pre-activation health check pattern.
  let activationDeniedReason = null;
  const isNetworkSource =
    providerSettings.source === "openai" ||
    providerSettings.source === "anthropic" ||
    providerSettings.source === "ollama";

  // Refuse to enable a network provider with an empty model — otherwise the
  // service-worker / server silently falls back to a hardcoded default and
  // the user thinks they're talking to the model they picked.
  if (providerSettings.enabled && isNetworkSource && !providerSettings.model) {
    providerSettings.enabled = false;
    if (DOM.providerEnabledToggle) DOM.providerEnabledToggle.checked = false;
    activationDeniedReason = "model is required";
    addLog(
      `Provider activation denied: pick a model for ${formatProviderLabel(providerSettings.source)}`,
      "error",
    );
  }

  if (!skipTest && providerSettings.enabled && isNetworkSource) {
    updateProviderUI("Testing connection before activating…");
    const test = await runConnectionTest(providerSettings);
    if (!test.ok) {
      providerSettings.enabled = false;
      if (DOM.providerEnabledToggle) DOM.providerEnabledToggle.checked = false;
      activationDeniedReason = test.error || "connection test failed";
      addLog(
        `Provider activation denied: ${activationDeniedReason}`,
        "error",
      );
    } else {
      addLog(
        `Provider connection OK (${test.latencyMs}ms${test.detail ? ` · ${test.detail}` : ""})`,
        "success",
      );
    }
  }

  await chrome.storage.local.set({
    aiProviderSource: providerSettings.source,
    aiProviderModel: providerSettings.model,
    aiProviderBaseUrl: providerSettings.baseUrl,
    aiProviderCliBinary: providerSettings.cliBinary,
    aiProviderCliKind: providerSettings.cliKind,
    aiProviderCliExtraArgs: providerSettings.cliExtraArgs,
    aiProviderCliModel: providerSettings.cliModel,
    aiProviderEnabled: providerSettings.enabled,
    aiProviderPreset: providerSettings.preset,
  });
  // Persist API key into RAM-only session storage (never written to disk).
  try {
    _secretArea.set({ aiProviderApiKey: providerSettings.apiKey });
    chrome.storage.local.remove("aiProviderApiKey");
  } catch (_) {}

  const response = await sendRuntimeMessage({
    type: "SET_AI_PROVIDER",
    provider: {
      source: providerSettings.source,
      apiKey: providerSettings.apiKey,
      model: providerSettings.model,
      baseUrl: providerSettings.baseUrl,
      cliBinary: providerSettings.cliBinary,
      cliKind: providerSettings.cliKind,
      cliExtraArgs: providerSettings.cliExtraArgs,
      cliModel: providerSettings.cliModel,
      enabled: providerSettings.enabled,
      preset: providerSettings.preset,
    },
  });

  updateProviderUI(
    activationDeniedReason
      ? `✕ Activation denied: ${activationDeniedReason}`
      : undefined,
  );

  if (response?.success) {
    addLog(
      `AI provider saved: ${formatProviderLabel(providerSettings.source)}${providerSettings.enabled ? " · enabled" : ""}`,
      activationDeniedReason ? "warn" : "success",
    );
  } else {
    addLog(response?.error || "Failed to save AI provider settings", "error");
  }
}

// ─── Connection test (popup → SW → provider API) ────────────
// Calls the service worker which performs the actual network ping
// in its own context. Returns { ok, latencyMs, error, detail }.
async function runConnectionTest(settings) {
  try {
    const resp = await sendRuntimeMessage({
      type: "TEST_AI_PROVIDER",
      provider: {
        source: settings.source,
        apiKey: settings.apiKey,
        model: settings.model,
        baseUrl: settings.baseUrl,
      },
    });
    if (resp && resp.success && resp.ok) {
      return {
        ok: true,
        latencyMs: resp.latencyMs || 0,
        detail: resp.detail || "",
      };
    }
    return {
      ok: false,
      error: (resp && (resp.error || resp.detail)) || "no response",
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function testProviderConnection() {
  if (!DOM.testProviderBtn) return;
  const settings = {
    source: DOM.providerSelect?.value || "ide",
    apiKey: DOM.providerApiKey?.value?.trim() || "",
    model: DOM.providerModel?.value?.trim() || "",
    baseUrl: DOM.providerBaseUrl?.value?.trim() || "",
  };
  if (settings.source === "ollama") {
    settings.baseUrl = _normalizeOllamaBaseUrl(settings.baseUrl);
    if (DOM.providerBaseUrl) DOM.providerBaseUrl.value = settings.baseUrl;
  }
  if (settings.source === "cli") {
    await testCliConnection();
    return;
  }
  if (settings.source === "ide") {
    updateProviderUI(
      "Test connection applies to API providers and Local CLI — IDE Agent runs in your IDE.",
    );
    return;
  }
  if (
    (settings.source === "openai" || settings.source === "anthropic") &&
    !settings.apiKey
  ) {
    updateProviderUI("Enter an API key before testing.");
    return;
  }
  DOM.testProviderBtn.disabled = true;
  updateProviderUI("Testing connection…");
  try {
    const t0 = Date.now();
    const test = await runConnectionTest(settings);
    const elapsed = Date.now() - t0;
    if (test.ok) {
      const latency = test.latencyMs || elapsed;
      const detail = test.detail ? ` · ${test.detail}` : "";
      updateProviderUI(`✓ Connected · ${latency}ms${detail}`);
      addLog(
        `Provider test OK: ${formatProviderLabel(settings.source)} (${latency}ms)`,
        "success",
      );
    } else {
      updateProviderUI(`✕ ${(test.error || "test failed").substring(0, 140)}`);
      addLog(`Provider test failed: ${test.error}`, "error");
    }
  } finally {
    DOM.testProviderBtn.disabled = false;
  }
}

// ─── Preset application ─────────────────────────────────────
// Applies a preset by writing source + baseUrl + model into the form.
// Suppresses field-event handlers so we don't trigger autosave or
// preset-reset partway through. Saves at the end (without test) so
// the user still has to explicitly opt-in by toggling "Enable".
function applyPreset(presetKey) {
  const preset = PROVIDER_PRESETS[presetKey];
  providerSettings.preset = presetKey;
  if (!preset) {
    // "custom" — no field changes, just persist the label
    chrome.storage.local.set({ aiProviderPreset: presetKey });
    updateProviderUI();
    return;
  }
  _suppressFieldEvents = true;
  try {
    if (DOM.providerSelect) DOM.providerSelect.value = preset.source;
    if (DOM.providerBaseUrl) DOM.providerBaseUrl.value = preset.baseUrl || "";
    if (DOM.providerModel) DOM.providerModel.value = preset.model || "";
    providerSettings.source = preset.source;
    providerSettings.baseUrl = preset.baseUrl || "";
    providerSettings.model = preset.model || "";
    // A non-custom preset always implies API-key mode (its source is a
    // direct network protocol). Keep the UI mode and persisted value
    // aligned so future loads land on the right tab.
    providerSettings.mode = "api";
    if (DOM.providerMode) DOM.providerMode.value = "api";
    try { chrome.storage.local.set({ aiProviderMode: "api" }); } catch (_) {}
  } finally {
    _suppressFieldEvents = false;
  }
  updateProviderUI();
  // Persist immediately, but skip the test — user must explicitly enable.
  saveProviderSettings({ skipTest: true });
}

function _resetPresetIfManualEdit() {
  if (!DOM.providerPreset) return;
  const current = DOM.providerPreset.value;
  if (current === "custom") return;
  const preset = PROVIDER_PRESETS[current];
  if (!preset) return;
  const stillMatches =
    DOM.providerSelect?.value === preset.source &&
    (DOM.providerBaseUrl?.value || "") === (preset.baseUrl || "") &&
    (DOM.providerModel?.value || "") === (preset.model || "");
  if (!stillMatches) {
    DOM.providerPreset.value = "custom";
    providerSettings.preset = "custom";
  }
}

// ─── CLI presence check ─────────────────────────────────────
// Asks the bridge to spawn `<binary> --version` (short timeout) so the
// user can verify the chosen CLI is installed and reachable on PATH
// before sending real chat messages. Requires the MCP bridge to be
// connected (CLI execution itself happens server-side).
function getCliInstallOutput(response) {
  return `${response?.error || ""}\n${response?.stderr || ""}\n${response?.stdout || ""}`;
}

function hasExplicitNpmPermissionError(output) {
  return (
    /\b(?:EACCES|EPERM)\b/i.test(output) ||
    /permission denied/i.test(output) ||
    /(?:mkdir|access|open).*\/(?:usr|opt)\/.*node_modules/i.test(output)
  );
}

function hasNpmPermissionError(response) {
  if (response?.permissionDenied) return true;
  return hasExplicitNpmPermissionError(getCliInstallOutput(response));
}

function isNpmInstallAlreadySatisfied(response) {
  const output = getCliInstallOutput(response);
  if (hasExplicitNpmPermissionError(output)) return false;
  return /\b(?:already\s+)?up to date\b/i.test(output);
}

function formatCliInstallFailure(response) {
  if (hasNpmPermissionError(response)) {
    return 'Permission denied by npm global install. Click "Copy command" and run it in your terminal, or fix your npm prefix.';
  }
  if (response?.manualInstall) {
    return 'Could not open a terminal for the install. Click "Copy command" and run it yourself.';
  }
  const err = response?.error || "CLI install failed";
  return `${err.substring(0, 120)} — try "Copy command" and run it yourself.`;
}

async function installDefaultCliPackage() {
  const kind = DOM.providerCliKind?.value || "claude";
  const info = getCliKindInfo(kind);
  if (!info.npmPackage || !info.binary) {
    updateProviderUI(
      "Custom CLI has no default npm package — install it manually and enter the binary.",
    );
    return;
  }

  const installCommand = info.install || `npm install -g ${info.npmPackage}`;
  // When popup.html is hosted inside the chat panel's settings iframe
  // its origin (chrome-extension://…) differs from the top frame
  // (the host page), and Chrome silently suppresses window.confirm()
  // from cross-origin subframes (intervention shipped in Chrome 92).
  // The suppressed call returns false, the function bails, and the
  // user sees nothing happen. In embedded mode the click on the
  // "Install with npm" button is itself the explicit consent, so
  // skip the modal there. Wrap the call in try/catch so any future
  // dialog-blocking policy can't silently kill the install path.
  const isEmbedded = document.body && document.body.classList.contains("embedded");
  let approved = true;
  if (!isEmbedded) {
    try {
      approved = window.confirm(
        `Install ${info.label}?\n\nAutoDOM will open a terminal on this machine and run:\n${installCommand}\n\nContinue?`,
      );
    } catch (_) {
      approved = true;
    }
  }
  if (!approved) {
    updateProviderUI("CLI install cancelled.");
    return;
  }

  if (DOM.providerCliBinary && !DOM.providerCliBinary.value.trim()) {
    DOM.providerCliBinary.value = info.binary;
  }
  await saveProviderSettings({ skipTest: true });

  if (DOM.cliPromptInstallBtn) DOM.cliPromptInstallBtn.disabled = true;
  if (DOM.checkCliBtn) DOM.checkCliBtn.disabled = true;
  DOM.providerStatus.textContent = `Opening a terminal to install ${info.label}…`;
  addLog(`Installing ${info.label}: ${installCommand}`, "info");

  try {
    const response = await sendRuntimeMessage({
      type: "INSTALL_CLI_PACKAGE",
      kind,
      binary: info.binary,
      npmPackage: info.npmPackage,
    });
    if (response?.ok) {
      // The bridge can either (a) launch a visible terminal and return
      // immediately (`launched: true`), or (b) run the install headlessly
      // and return when complete. Treat each differently — terminal
      // launches mean the install is still in progress.
      if (response.launched) {
        const terminalHint = response.terminalLabel
          ? ` (${response.terminalLabel})`
          : "";
        DOM.providerStatus.textContent = `→ Install opened in terminal${terminalHint}. Click "Re-detect" once it finishes.`;
        addLog(
          `Opened ${info.label} install in a terminal: ${installCommand}`,
          "info",
        );
      } else {
        DOM.providerStatus.textContent = `✓ Installed ${info.label}. Checking CLI…`;
        addLog(`Installed ${info.label}: ${installCommand}`, "success");
        await checkCliBinary();
      }
    } else {
      if (isNpmInstallAlreadySatisfied(response)) {
        DOM.providerStatus.textContent = `✓ ${info.label} is already up to date. Checking CLI…`;
        addLog(`${info.label} is already up to date: ${installCommand}`, "success");
        await checkCliBinary();
      } else {
        const message = formatCliInstallFailure(response);
        DOM.providerStatus.textContent = `✕ ${message}`;
        addLog(
          `CLI install failed: ${response?.error || message}${
            response?.stderr ? ` · ${response.stderr}` : ""
          }`,
          "error",
        );
      }
    }
  } catch (err) {
    DOM.providerStatus.textContent = `✕ ${err.message || err} — try "Copy command" and run it yourself.`;
    addLog(`CLI install error: ${err.message || err}`, "error");
  } finally {
    if (DOM.cliPromptInstallBtn) DOM.cliPromptInstallBtn.disabled = false;
    if (DOM.checkCliBtn) DOM.checkCliBtn.disabled = false;
  }
}

DOM.logClear.addEventListener("click", () => {
  activityStorage.set({ [ACTIVITY_LOG_KEY]: [] }).catch(() => {});
  activityLogs = [];
  renderActivityLogs([]);
});

// ─── Guardrails Event Listeners ──────────────────────────────
function sendRateLimitConfig(enabled) {
  sendRuntimeMessage({
    type: "UPDATE_GUARDRAILS",
    rateLimitConfig: {
      enabled,
      maxCallsPerDomain: parseInt(DOM.rateLimitMax?.value || "100", 10),
      windowMs: parseInt(DOM.rateLimitWindow?.value || "60000", 10),
    },
  });
}

if (DOM.rateLimitToggle) {
  DOM.rateLimitToggle.addEventListener("change", () => {
    const enabled = DOM.rateLimitToggle.checked;
    if (DOM.rateLimitSettings)
      DOM.rateLimitSettings.style.display = enabled ? "block" : "none";
    sendRateLimitConfig(enabled);
  });
}

if (DOM.rateLimitMax) {
  DOM.rateLimitMax.addEventListener("change", () => {
    if (DOM.rateLimitToggle?.checked) sendRateLimitConfig(true);
  });
}

if (DOM.rateLimitWindow) {
  DOM.rateLimitWindow.addEventListener("change", () => {
    if (DOM.rateLimitToggle?.checked) sendRateLimitConfig(true);
  });
}

if (DOM.confirmSubmitToggle) {
  DOM.confirmSubmitToggle.addEventListener("change", () => {
    sendRuntimeMessage({
      type: "UPDATE_GUARDRAILS",
      confirmBeforeSubmit: DOM.confirmSubmitToggle.checked,
    });
  });
}

if (DOM.tabIsolationToggle) {
  DOM.tabIsolationToggle.addEventListener("change", () => {
    chrome.storage.local.set({ isolationEnabled: DOM.tabIsolationToggle.checked });
  });
}

// Listen for status updates
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "STATUS_UPDATE") {
    const wasConnected = isConnected;
    isConnected = !!message.connected;
    linkStatus = { link: message.link, browsers: message.browsers };
    latestStatus = Object.assign({}, latestStatus || {}, message);
    if (typeof message.setupCommand === "string" && message.setupCommand) setupCommand = message.setupCommand;
    if (typeof message.setupIsScript === "boolean") setupIsScript = message.setupIsScript;
    updateUI();
    if (!wasConnected && isConnected) ensureCliDetection();
    if (message.log) {
      addLog(message.log, message.logLevel || "info");
    }
  }
  if (message.type === "TOOL_CALLED") {
    addLog(`Tool: ${message.tool}`, "success");
  }
  if (message.type === "AI_PROVIDER_STATUS") {
    if (message.provider) {
      const providerHasApiKeyField = Object.prototype.hasOwnProperty.call(
        message.provider,
        "apiKey",
      );
      const nextApiKey = providerHasApiKeyField
        ? message.provider.apiKey || ""
        : message.provider.hasApiKey
          ? providerSettings.apiKey || ""
          : "";
      providerSettings = {
        ...providerSettings,
        source: message.provider.source || providerSettings.source || "ide",
        apiKey: nextApiKey,
        model: message.provider.model || providerSettings.model || "",
      };
      if (DOM.providerSelect)
        DOM.providerSelect.value = providerSettings.source;
      if (DOM.providerModel)
        DOM.providerModel.value = providerSettings.model || "";
    }
    // Ignore service-worker statusText — popup recomputes it locally
    // using the active preset (e.g. "DeepSeek" instead of "GPT").
    updateProviderUI();
  }
});

// ─── UI Helpers ──────────────────────────────────────────────
const STATUS_POLL_MS = 2000;
const DOT_CARD_CLASS = {
  green: "connected",
  grey: "",
  amber: "warn",
  red: "error",
};

// A failed GET_STATUS (the worker waking up, a busy moment) keeps the last
// good status on screen; only this many failures in a row show the failure.
const STATUS_FAILS_BEFORE_SHOWN = 3;
let _statusFailures = 0;
let _statusInFlight = null;

// Asks the service worker for the current status and re-renders. Used for
// the first paint, after a switch, and by the 2 s poll. A request already in
// flight is shared instead of starting another.
function refreshStatus() {
  if (!_statusInFlight) {
    _statusInFlight = _fetchStatus().finally(() => {
      _statusInFlight = null;
    });
  }
  return _statusInFlight;
}

async function _fetchStatus() {
  const response = await sendRuntimeMessage({ type: "GET_STATUS" });
  const wasConnected = isConnected;
  if (response && !response.error) {
    _statusFailures = 0;
    isConnected = !!response.connected;
    linkStatus = { link: response.link, browsers: response.browsers };
    latestStatus = response;
    if (typeof response.setupCommand === "string" && response.setupCommand) setupCommand = response.setupCommand;
    if (typeof response.setupIsScript === "boolean") setupIsScript = response.setupIsScript;
  } else {
    _statusFailures += 1;
    if (_statusFailures < STATUS_FAILS_BEFORE_SHOWN) return response;
    isConnected = false;
    linkStatus = {};
    latestStatus = null;
  }
  updateUI();
  if (!wasConnected && isConnected) ensureCliDetection();
  return response;
}

// Writes AutoDOMLinkView.linkView(...) into the Status tab. No status
// decisions here: the word, dot, button and browser rows all come from it.
function updateUI() {
  const view = AutoDOMLinkView.linkView(linkStatus);
  const dotClass = DOT_CARD_CLASS[view.dot];
  DOM.statusCard.className = dotClass ? `status-card ${dotClass}` : "status-card";
  DOM.statusCard.dataset.dot = view.dot;
  DOM.statusLabel.textContent = view.word;
  DOM.statusDetail.textContent = view.detail;
  DOM.statusDetail.hidden = !view.detail;

  if (view.button) {
    DOM.useBrowserBtn.textContent = view.button.label;
    DOM.useBrowserBtn.disabled = view.button.disabled;
    DOM.useBrowserBtn.hidden = false;
  } else {
    DOM.useBrowserBtn.hidden = true;
  }

  DOM.browsersBlock.hidden = !view.showBrowsers;
  DOM.browsersList.textContent = "";
  if (view.showBrowsers) {
    for (const row of view.rows) {
      const li = document.createElement("li");
      li.className = `browser-row ${row.state}`;
      const name = document.createElement("span");
      name.className = "browser-name";
      name.textContent = row.label;
      const state = document.createElement("span");
      state.className = "browser-state";
      state.textContent = row.state;
      li.append(name, state);
      DOM.browsersList.append(li);
    }
  }

  renderNotices();
  updateProviderUI();
}

function formatProviderLabel(source) {
  // Prefer the human-readable preset label when one is active — e.g.
  // a DeepSeek preset (source=openai) should display as "DeepSeek",
  // not "GPT".
  const presetKey = providerSettings.preset || "custom";
  if (presetKey && presetKey !== "custom") {
    const presetLabels = {
      "openai-official": "OpenAI",
      "anthropic-official": "Anthropic Claude",
      "ollama-local": "Ollama",
      deepseek: "DeepSeek",
      zhipu: "Zhipu GLM",
      moonshot: "Kimi (Moonshot)",
      qianfan: "Baidu Qianfan",
      dashscope: "Alibaba DashScope",
    };
    if (presetLabels[presetKey]) return presetLabels[presetKey];
  }
  switch (source) {
    case "openai":
      return "OpenAI-compatible";
    case "anthropic":
      return "Anthropic";
    case "ollama":
      return "Ollama";
    case "cli":
      return "Local CLI";
    default:
      return "IDE Agent";
  }
}

// Helper: show/hide a field row. If the element sits inside a
// `.field-group` wrapper (label + input together), toggle the wrapper so
// the orphan label doesn't linger when its input is hidden.
function _setFieldVisible(el, visible) {
  if (!el) return;
  const target = el.closest(".field-group") || el;
  target.style.display = visible ? "" : "none";
}

// Renders the inline CLI install/help prompt under the Local CLI inputs.
// Visible only when source === "cli". Surfaces the default binary name
// for the chosen kind, the install command, and a docs link so a new
// user can get to a working state without leaving the popup.
function renderCliPrompt() {
  if (!DOM.cliPromptBox) return;
  const source = providerSettings.source || "ide";
  if (source !== "cli") {
    DOM.cliPromptBox.style.display = "none";
    return;
  }
  const kind = DOM.providerCliKind?.value || providerSettings.cliKind || "claude";
  const info = getCliKindInfo(kind);
  const currentBinary = (DOM.providerCliBinary?.value || "").trim();
  const isDefaultBinary = !!info.binary && currentBinary === info.binary;
  // Install help only once detection says the CLI is missing (or for a
  // custom command); an installed CLI needs no prompt.
  const detected = cliScanState.byKind[kind];
  if (kind !== "custom" && (!detected || detected.found)) {
    DOM.cliPromptBox.style.display = "none";
    return;
  }

  // If the user supplied a custom binary/path, the default npm package prompt
  // may be misleading. Keep it visible for empty/default binaries so missing
  // npm-installed CLIs are still discoverable from the settings UI.
  if (currentBinary && !isDefaultBinary) {
    DOM.cliPromptBox.style.display = "none";
    return;
  }

  DOM.cliPromptBox.style.display = "";
  if (DOM.cliPromptText) {
    const base = info.binary
      ? currentBinary
        ? `${info.label} ('${info.binary}') was not found on the bridge host. Install its npm package:`
        : `${info.label} not configured. Default binary: '${info.binary}'. Install it with npm or use the default binary:`
      : `${info.label} selected — enter the binary name or absolute path above.`;
    DOM.cliPromptText.textContent = info.authHint
      ? `${base}\nAuth: ${info.authHint}`
      : base;
  }
  if (DOM.cliPromptInstall) {
    DOM.cliPromptInstall.textContent = info.install;
    DOM.cliPromptInstall.style.display = info.install ? "" : "none";
  }
  if (DOM.cliPromptUseDefault) {
    DOM.cliPromptUseDefault.style.display =
      info.binary && currentBinary !== info.binary ? "" : "none";
  }
  if (DOM.cliPromptInstallBtn) {
    DOM.cliPromptInstallBtn.style.display =
      info.npmPackage && info.binary ? "" : "none";
  }
  if (DOM.cliPromptDocsBtn) {
    DOM.cliPromptDocsBtn.style.display = info.docsUrl ? "" : "none";
  }
}

function _normalizedProviderBaseUrl(url) {
  return String(url || "")
    .trim()
    .toLowerCase()
    .replace(/\/+$/, "");
}

function _isBareOllamaBaseUrl(url) {
  return /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):11434$/.test(
    _normalizedProviderBaseUrl(url),
  );
}

function _normalizeOllamaBaseUrl(raw) {
  const base = String(raw || "http://localhost:11434").trim() || "http://localhost:11434";
  return base
    .replace(/\/+$/, "")
    .replace(/\/api\/(?:tags|chat)$/i, "")
    .replace(/\/v1\/chat\/completions$/i, "");
}

function _modelLooksCompatibleWithProvider(model, source, baseUrl, cliKind = "") {
  const id = String(model || "").trim();
  if (!id) return false;
  const d = id.toLowerCase();
  const s = (source || "").toLowerCase();
  const base = _normalizedProviderBaseUrl(baseUrl);

  if (s === "anthropic") return d.startsWith("claude");
  if (s === "openai") {
    if (!base || /api\.openai\.com/.test(base) || _isBareOllamaBaseUrl(base)) {
      return /^(gpt|o\d|text-|chatgpt)/.test(d);
    }
    if (/deepseek/.test(base)) return d.startsWith("deepseek");
    if (/bigmodel|zhipu/.test(base)) return d.startsWith("glm");
    if (/moonshot|kimi/.test(base)) return /^(moonshot|kimi)/.test(d);
    if (/qianfan|baidubce/.test(base)) return /^(ernie|qianfan)/.test(d);
    if (/dashscope|aliyuncs/.test(base)) return /^(qwen|qwq)/.test(d);
    return true;
  }
  if (s === "ollama") {
    return !d.startsWith("claude") && !/^(gpt-(?:3|4|5)|o\d|chatgpt|text-)/.test(d);
  }
  if (s === "cli" || s === "ide") return false;
  return true;
}

function _defaultModelForProvider(source, baseUrl, cliKind = "") {
  const s = (source || "").toLowerCase();
  const base = _normalizedProviderBaseUrl(baseUrl);
  const cli = (cliKind || "").toLowerCase();
  if (s === "anthropic") return "claude-3-7-sonnet-latest";
  if (s === "ollama") return "llama3.2";
  if (s === "cli" || s === "ide") {
    // Don't hardcode a model for CLI providers — let the locally-installed
    // CLI use whatever it's configured with (its own default / login).
    return "";
  }
  if (s !== "openai") return "";
  if (/deepseek/.test(base)) return "deepseek-chat";
  if (/bigmodel|zhipu/.test(base)) return "glm-4-plus";
  if (/moonshot|kimi/.test(base)) return "moonshot-v1-8k";
  if (/qianfan|baidubce/.test(base)) return "ernie-4.0-8k";
  if (/dashscope|aliyuncs/.test(base)) return "qwen-turbo";
  return "gpt-4.1";
}

function updateProviderUI(statusOverride) {
  if (!DOM.providerStatus) return;

  const source = providerSettings.source || "ide";
  const label = formatProviderLabel(source);
  const isCli = source === "cli";
  const isIde = source === "ide";
  const mode = providerSettings.mode || deriveModeFromSource(source);
  const isApiMode = mode === "api";
  const isCliMode = mode === "cli";
  const isIdeMode = mode === "ide";

  // Surface the active provider as a compact badge in the panel header
  // so the user can tell at a glance which path is wired up.
  const badge = document.getElementById("providerBadge");
  if (badge) badge.textContent = label;

  // ─── Field visibility by Mode ─────────────────────────
  // API mode → preset + model + apiKey + baseUrl. CLI mode → CLI fields.
  // IDE mode → only the mode selector itself.
  _setFieldVisible(DOM.providerPresetGroup, isApiMode);
  _setFieldVisible(DOM.providerModel, isApiMode);
  _setFieldVisible(DOM.providerApiKey, isApiMode);
  _setFieldVisible(DOM.providerBaseUrl, isApiMode);
  _setFieldVisible(DOM.providerCliKind, isCliMode);
  _setFieldVisible(DOM.providerCliModelGroup, isCliMode);
  if (DOM.cliAdvanced) {
    DOM.cliAdvanced.style.display = isCliMode ? "" : "none";
    // Custom commands need a binary, so keep Advanced open for them.
    if (isCliMode && _selectedCliKind() === "custom") DOM.cliAdvanced.open = true;
  }
  // Protocol picker is only needed in API mode + Custom preset (when
  // the user wants to point at a non-listed OpenAI-compatible endpoint).
  const presetKey = providerSettings.preset || "custom";
  _setFieldVisible(
    DOM.providerSelectGroup,
    isApiMode && presetKey === "custom",
  );
  // The "Enable direct provider" checkbox only makes sense in API mode.
  if (DOM.providerEnabledToggle?.parentElement) {
    DOM.providerEnabledToggle.parentElement.style.display = isApiMode ? "" : "none";
  }

  if (DOM.providerApiKey) {
    DOM.providerApiKey.disabled = source === "ide" || source === "ollama";
    const friendly = formatProviderLabel(source);
    DOM.providerApiKey.placeholder =
      source === "openai"
        ? `${friendly} API key`
        : source === "anthropic"
          ? `${friendly} API key`
          : source === "ollama"
            ? "Not required for local Ollama"
            : "Not required for IDE Agent mode";
  }

  if (DOM.providerModel) {
    DOM.providerModel.disabled = source === "ide";
    const baseUrl = DOM.providerBaseUrl?.value || providerSettings.baseUrl || "";
    const cliKind = DOM.providerCliKind?.value || providerSettings.cliKind || "";
    const currentModel = (DOM.providerModel.value || providerSettings.model || "").trim();
    const fallbackModel = _defaultModelForProvider(source, baseUrl, cliKind);
    const isCliLike = source === "cli" || source === "ide";
    // For CLI/IDE providers we never auto-fill or persist a model — the
    // locally-installed CLI owns that choice. Use CLI extra args for an
    // explicit --model override.
    const nextModel = isCliLike
      ? ""
      : !currentModel
        ? fallbackModel
        : _modelLooksCompatibleWithProvider(currentModel, source, baseUrl, cliKind)
          ? currentModel
          : fallbackModel;
    if (DOM.providerModel.value !== nextModel) {
      DOM.providerModel.value = nextModel;
    }
    if (isCliLike) {
      DOM.providerModel.placeholder = "Leave blank to use the CLI's configured default";
    }
    providerSettings.model = nextModel;
  }

  if (DOM.providerBaseUrl) {
    DOM.providerBaseUrl.disabled = source === "ide";
    if (!DOM.providerBaseUrl.value && source === "ollama") {
      DOM.providerBaseUrl.value = "http://localhost:11434";
    }
  }

  // Binary placeholder shows what auto-detect resolved to.
  if (DOM.providerCliBinary) {
    const r = cliScanState.byKind[_selectedCliKind()];
    DOM.providerCliBinary.placeholder =
      _selectedCliKind() === "custom"
        ? "Binary name or absolute path (required)"
        : r?.path
          ? `Auto: ${r.path}`
          : "Auto-detect on PATH";
  }

  // "Check CLI" button is only useful in CLI mode
  _setFieldVisible(DOM.checkCliBtn, isCli);
  if (isCliMode) {
    renderCliSummary();
    ensureCliDetection();
  }

  // Render the inline CLI install/help prompt (no-op for non-CLI sources)
  renderCliPrompt();

  if (statusOverride) {
    DOM.providerStatus.textContent = statusOverride;
    return;
  }

  if (source === "ide") {
    DOM.providerStatus.textContent = isConnected
      ? "Using IDE Agent over MCP"
      : "IDE Agent selected — connect MCP to enable full AI";
    return;
  }

  if (isCli) {
    const bin = (providerSettings.cliBinary || "").trim();
    const kind = providerSettings.cliKind || "claude";
    DOM.providerStatus.textContent = bin
      ? `Local ${kind} CLI · ${bin} — Test runs it once end to end`
      : `Local CLI selected — set the binary (e.g. claude or codex)`;
    return;
  }

  const hasApiKey = !!(providerSettings.apiKey || "").trim();
  const model = (providerSettings.model || "").trim();
  if (source === "ollama") {
    DOM.providerStatus.textContent = model
      ? `Ollama ready · ${model}`
      : "Ollama selected · default model: llama3.2";
  } else {
    DOM.providerStatus.textContent = hasApiKey
      ? `${label} ready${model ? ` · ${model}` : ""}`
      : `${label} selected — add API key to enable direct AI`;
  }
}

const tabSelect = $("#tabSelect");
const refreshTabsBtn = $("#refreshTabsBtn");

async function refreshTabInfo() {
  try {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    const activeTab = tabs.find((t) => t.active);

    // Update URL display
    if (activeTab) {
      DOM.tabUrl.textContent = activeTab.url || "—";
    } else {
      DOM.tabUrl.textContent = "—";
    }

    // Populate dropdown
    tabSelect.innerHTML = "";
    tabs.forEach((tab) => {
      const option = document.createElement("option");
      option.value = tab.id;
      option.textContent = `${tab.title || "(Untitled)"}`;
      if (tab.active) {
        option.selected = true;
      }
      tabSelect.appendChild(option);
    });
  } catch (e) {
    DOM.tabUrl.textContent = "—";
    tabSelect.innerHTML = '<option value="">Error loading tabs</option>';
  }
}

// Listen for dropdown changes to switch the active tab
tabSelect.addEventListener("change", async (e) => {
  const tabId = parseInt(e.target.value, 10);
  if (!isNaN(tabId)) {
    try {
      await chrome.tabs.update(tabId, { active: true });
      addLog(`Switched focus to tab ${tabId}`, "info");
      refreshTabInfo();
    } catch (err) {
      addLog(`Failed to switch tab: ${err.message}`, "error");
    }
  }
});

// Refresh button reloads the tab list
refreshTabsBtn.addEventListener("click", () => {
  refreshTabInfo();
  addLog("Refreshed tab list", "info");
});

function addLog(text, level = "info") {
  appendActivityLog(level, text, "popup");
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

function appendActivityLog(level, text, source = "popup") {
  const entry = {
    ts: Date.now(),
    level: level || "info",
    source,
    text: String(text || ""),
  };
  activityStorage.get([ACTIVITY_LOG_KEY], (result) => {
    const logs = Array.isArray(result?.[ACTIVITY_LOG_KEY])
      ? result[ACTIVITY_LOG_KEY]
      : [];
    logs.push(entry);
    if (logs.length > 250) {
      logs.splice(0, logs.length - 250);
    }
    activityStorage.set({ [ACTIVITY_LOG_KEY]: logs }).catch(() => {});
  });
}

function renderActivityLogs(entries) {
  if (!DOM.logContainer) return;
  const logs = filterActivityLogs(
    Array.isArray(entries) ? entries : [],
    activityFilter,
  );
  DOM.logContainer.innerHTML = "";
  if (logs.length === 0) {
    const emptyMessage =
      activityFilter === "all"
        ? "No activity yet."
        : "No matching activity yet.";
    DOM.logContainer.innerHTML = `<div class="log-entry log-info">${emptyMessage}</div>`;
    return;
  }
  for (const item of logs) {
    const entry = document.createElement("div");
    entry.className = `log-entry log-${item.level || "info"}`;
    const now = new Date(item.ts || Date.now());
    const time = now.toLocaleTimeString("en-US", {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const source =
      item.source && item.source !== "popup" ? `[${item.source}] ` : "";
    entry.innerHTML = `<span class="log-time">${time}</span>${escapeHtml(source + (item.text || ""))}`;
    DOM.logContainer.appendChild(entry);
  }
  DOM.logContainer.scrollTop = DOM.logContainer.scrollHeight;
}

function filterActivityLogs(entries, filter) {
  if (!Array.isArray(entries) || filter === "all") {
    return Array.isArray(entries) ? entries : [];
  }

  return entries.filter((item) => (item?.level || "info") === filter);
}

// ─── Tool Error Logs Tab ─────────────────────────────────────

let _toolLogs = { extensionLogs: [], serverLogs: [], logFile: null };

function renderToolLogs() {
  const container = $("#toolLogContainer");
  if (!container) return;

  const sourceFilter = $("#logSourceFilter")?.value || "all";
  let entries = [];

  if (sourceFilter !== "server") {
    (_toolLogs.extensionLogs || []).forEach((e) =>
      entries.push({ ...e, source: "extension" }),
    );
  }
  if (sourceFilter !== "extension") {
    (_toolLogs.serverLogs || []).forEach((e) =>
      entries.push({ ...e, source: "server" }),
    );
  }

  entries.sort((a, b) => (a.ts > b.ts ? 1 : -1));

  if (entries.length === 0) {
    container.innerHTML =
      '<div class="log-entry log-info">No tool errors recorded.</div>';
    return;
  }

  container.innerHTML = entries
    .map((e) => {
      const time = e.ts ? e.ts.slice(11, 19) : "";
      const badge = e.source === "server" ? "[server]" : "[ext]";
      return `<div class="log-entry log-error"><span class="log-time">${escapeHtml(time)}</span> <span class="log-badge">${badge}</span> <strong>${escapeHtml(e.tool || "?")}</strong>: ${escapeHtml(e.error || "")}${e.extra ? " · " + escapeHtml(String(e.extra)) : ""}</div>`;
    })
    .join("");

  container.scrollTop = container.scrollHeight;
}

async function fetchToolLogs() {
  const btn = $("#fetchLogsBtn");
  if (btn) btn.textContent = "Loading…";

  try {
    const response = await sendRuntimeMessage({ type: "GET_TOOL_LOGS" });
    if (response) {
      _toolLogs = {
        extensionLogs: response.extensionLogs || [],
        serverLogs: response.serverLogs || [],
        logFile: response.logFile || null,
      };
    }
  } catch (e) {
    _toolLogs = { extensionLogs: [], serverLogs: [], logFile: null };
  }

  const hint = $("#logFilePath");
  if (hint) {
    hint.textContent = _toolLogs.logFile
      ? `Server log file: ${_toolLogs.logFile}`
      : "";
  }

  renderToolLogs();
  if (btn) btn.textContent = "Refresh";
}

function initToolLogsTab() {
  const fetchBtn = $("#fetchLogsBtn");
  if (fetchBtn) fetchBtn.addEventListener("click", fetchToolLogs);

  const clearBtn = $("#clearToolLogsBtn");
  if (clearBtn) {
    clearBtn.addEventListener("click", async () => {
      // Optimistic local clear so the UI feels instant.
      _toolLogs = { extensionLogs: [], serverLogs: [], logFile: _toolLogs.logFile };
      renderToolLogs();
      try {
        await sendRuntimeMessage({ type: "CLEAR_TOOL_LOGS" });
      } catch (_) {}
      // Re-render in case the server ack updated logFile, and to mask
      // any in-flight response that arrived between optimistic clear and
      // server ack.
      _toolLogs = { extensionLogs: [], serverLogs: [], logFile: _toolLogs.logFile };
      renderToolLogs();
    });
  }

  const sourceFilter = $("#logSourceFilter");
  if (sourceFilter) sourceFilter.addEventListener("change", renderToolLogs);

  // Auto-load when tab becomes active
  document.addEventListener(TAB_ACTIVATED_EVENT, (event) => {
    if (event.detail?.tab === "logs") fetchToolLogs();
  });
}

initToolLogsTab();

// ─── Bridge check / Fix ──────────────────────────────────────
// Asks the service worker to diagnose the extension ↔ bridge link (and,
// through the com.autodom.bridge native helper, every AutoDOM server
// process), then repairs it on demand: reap orphans/zombies, start a fresh
// primary if none owns the port, reconnect.
function initBridgeCheck() {
  const checkBtn = $("#bridgeCheckBtn");
  const fixBtn = $("#bridgeFixBtn");
  const list = $("#bridgeCheckList");
  const meta = $("#bridgeCheckMeta");
  const helperHint = $("#bridgeHelperHint");
  const helperCmd = $("#bridgeHelperCommand");
  const copyBtn = $("#copyBridgeHelperCommandBtn");
  if (!checkBtn || !fixBtn || !list) return;

  let busy = false;
  let lastAutoCheck = 0;

  const renderRows = (rows, kind = "check") => {
    list.innerHTML = rows
      .map((r) => {
        const cls = kind === "check" ? r.status : r.ok ? "step-ok" : "step-fail";
        return (
          `<li class="bridge-check-row ${cls}">` +
          `<span class="dot" aria-hidden="true"></span>` +
          `<span class="label">${escapeHtml(r.label)}</span>` +
          `<span class="detail">${escapeHtml(r.detail || "")}</span>` +
          `</li>`
        );
      })
      .join("");
  };

  const renderCheck = (res, prefixRows = []) => {
    if (!res?.ok || !Array.isArray(res.rows)) {
      renderRows([{ label: "Check failed", status: "fail", detail: res?.error || "Background worker unavailable" }]);
      fixBtn.disabled = false;
      return;
    }
    bridgeCheckVerdict = res.verdict;
    renderRows(res.rows);
    if (prefixRows.length) {
      list.insertAdjacentHTML(
        "afterbegin",
        prefixRows
          .map(
            (r) =>
              `<li class="bridge-check-row ${r.ok ? "step-ok" : "step-fail"}">` +
              `<span class="dot" aria-hidden="true"></span>` +
              `<span class="label">Fix · ${escapeHtml(r.label)}</span>` +
              `<span class="detail">${escapeHtml(r.detail || "")}</span></li>`,
          )
          .join(""),
      );
    }
    fixBtn.disabled = !res.rows.some((r) => r.status !== "ok" && r.fixable);
    if (helperHint && helperCmd) {
      helperCmd.textContent = res.helperCommand || "autodom setup";
      const helperText = $("#bridgeHelperText");
      if (helperText && res.helperHint) helperText.textContent = res.helperHint;
      helperHint.hidden = res.helper;
    }
    if (meta) {
      const label = { ok: "All good", warn: "Needs attention", fail: "Broken" }[res.verdict] || "";
      meta.textContent = `${label} · port ${res.port} · checked ${new Date(res.checkedAt).toLocaleTimeString()}`;
    }
    updateUI();
  };

  const setBusy = (value, text) => {
    busy = value;
    checkBtn.disabled = value;
    if (value) fixBtn.disabled = true;
    if (value && meta && text) meta.textContent = text;
  };

  const runCheck = async () => {
    if (busy) return;
    setBusy(true, "Checking…");
    try {
      renderCheck(await sendRuntimeMessage({ type: "AUTODOM_BRIDGE_CHECK" }));
    } finally {
      busy = false;
      checkBtn.disabled = false;
    }
  };

  checkBtn.addEventListener("click", runCheck);

  fixBtn.addEventListener("click", async () => {
    if (busy) return;
    setBusy(true, "Fixing… (flush stale servers, restart bridge, reconnect)");
    addLog("Bridge fix started", "info");
    try {
      const res = await sendRuntimeMessage({ type: "AUTODOM_BRIDGE_FIX" });
      if (!res?.ok || !Array.isArray(res.steps)) {
        renderRows([{ label: "Fix failed", status: "fail", detail: res?.error || "Background worker unavailable" }]);
        addLog(`Bridge fix failed: ${res?.error || "unknown"}`, "error");
        return;
      }
      for (const st of res.steps) {
        addLog(`Bridge fix · ${st.label}: ${st.detail || (st.ok ? "ok" : "failed")}`, st.ok ? "success" : "warn");
      }
      renderCheck(res.check, res.steps);
    } finally {
      busy = false;
      checkBtn.disabled = false;
    }
  });

  if (copyBtn && helperCmd) {
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(helperCmd.textContent || "");
        addLog("Setup command copied", "success");
      } catch (err) {
        addLog(`Copy failed: ${err?.message || err}`, "error");
      }
    });
  }

  // Check automatically when the Status tab opens and when the bridge
  // drops, throttled so a reconnect storm doesn't queue checks.
  const autoCheck = () => {
    if (busy || Date.now() - lastAutoCheck < 15000) return;
    lastAutoCheck = Date.now();
    void runCheck();
  };
  document.addEventListener(TAB_ACTIVATED_EVENT, (event) => {
    if (event.detail?.tab === "status") autoCheck();
  });
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "STATUS_UPDATE" && message.connected === false) autoCheck();
    if (message?.type === "STATUS_UPDATE" && message.connected === true && bridgeCheckVerdict === "fail") {
      // The link recovered on its own; refresh the stale failure rows.
      lastAutoCheck = 0;
      autoCheck();
    }
  });
  bridgeAutoCheck = autoCheck;
}

initBridgeCheck();

// ─── Security tab (Ask Before Act) ───────────────────────────
function initSecurityTab() {
  const enabled = $("#gateEnabledToggle");
  const silent = $("#gateSilentReadsToggle");
  const permTable = $("#permTable");
  const auditContainer = $("#auditContainer");
  const refreshPerms = $("#refreshPermsBtn");
  const clearPerms = $("#clearPermsBtn");
  const refreshAudit = $("#refreshAuditBtn");
  const clearAudit = $("#clearAuditBtn");
  if (!enabled || !silent || !permTable || !auditContainer) return;

  async function loadState() {
    const resp = await sendRuntimeMessage({ type: "ACTION_GATE_GET_STATE" });
    if (!resp?.ok) {
      permTable.innerHTML = `<div class="log-entry log-error">Failed to load: ${escapeHtml(resp?.error || "unknown")}</div>`;
      return;
    }
    enabled.checked = !!resp.settings?.enabled;
    silent.checked = !!resp.settings?.silentReads;
    renderPermissions(resp.permissions || {});
    renderAudit(resp.audit || []);
  }

  function renderPermissions(perms) {
    const origins = Object.keys(perms);
    if (!origins.length) {
      permTable.innerHTML =
        '<div class="log-entry log-info">No per-site permissions saved yet.</div>';
      return;
    }
    permTable.innerHTML = "";
    origins.sort().forEach((origin) => {
      const row = document.createElement("div");
      row.className = "perm-row";
      const left = document.createElement("div");
      const o = document.createElement("div");
      o.className = "perm-origin";
      o.textContent = origin;
      const cats = document.createElement("div");
      cats.className = "perm-cats";
      const pairs = Object.entries(perms[origin]?.categories || {})
        .map(([k, v]) => `${k}:${v}`)
        .join("  ");
      cats.textContent = pairs || "no rules";
      left.appendChild(o);
      left.appendChild(cats);
      const btn = document.createElement("button");
      btn.className = "perm-revoke";
      btn.textContent = "Revoke";
      btn.addEventListener("click", async () => {
        await sendRuntimeMessage({ type: "ACTION_GATE_REVOKE_ORIGIN", origin });
        loadState();
      });
      row.appendChild(left);
      row.appendChild(btn);
      permTable.appendChild(row);
    });
  }

  function renderAudit(entries) {
    if (!entries.length) {
      auditContainer.innerHTML =
        '<div class="log-entry log-info">No audited actions yet.</div>';
      return;
    }
    auditContainer.innerHTML = "";
    // Newest first
    entries
      .slice()
      .reverse()
      .forEach((e) => {
        const row = document.createElement("div");
        row.className = "audit-row";
        const ts = new Date(e.t || Date.now()).toLocaleTimeString();
        const cls = e.decision?.startsWith("allow")
          ? "audit-decision-allow"
          : "audit-decision-deny";
        row.innerHTML =
          `<span>${ts}</span>` +
          `<span class="${cls}">${escapeHtml(e.decision || "?")}</span>` +
          `<span>${escapeHtml(e.category || "?")}</span>` +
          `<span>${escapeHtml(e.toolName || "?")}</span>` +
          `<span style="flex:1;color:var(--text-muted)">${escapeHtml(e.origin || "")}</span>`;
        auditContainer.appendChild(row);
      });
  }

  enabled.addEventListener("change", () =>
    sendRuntimeMessage({
      type: "ACTION_GATE_UPDATE_SETTINGS",
      patch: { enabled: enabled.checked },
    }),
  );
  silent.addEventListener("change", () =>
    sendRuntimeMessage({
      type: "ACTION_GATE_UPDATE_SETTINGS",
      patch: { silentReads: silent.checked },
    }),
  );
  refreshPerms?.addEventListener("click", loadState);
  refreshAudit?.addEventListener("click", loadState);
  clearPerms?.addEventListener("click", async () => {
    await sendRuntimeMessage({ type: "ACTION_GATE_CLEAR_PERMISSIONS" });
    loadState();
  });
  clearAudit?.addEventListener("click", async () => {
    await sendRuntimeMessage({ type: "ACTION_GATE_CLEAR_AUDIT" });
    loadState();
  });

  // Refresh whenever the user actually opens the tab.
  document.addEventListener(TAB_ACTIVATED_EVENT, (event) => {
    if (event.detail?.tab === "security") loadState();
  });

  loadState();
}

// ─── Provider tuning (effort, temperature, tokens) ───────────
// Kept under one storage key the service worker watches (aiProviderTuning),
// apart from the provider's credentials and its connection test: changing how
// hard the model works needs no re-activation.
(function initProviderTuning() {
  const el = (id) => document.getElementById(id);
  const fields = { effort: el("providerEffort"), temperature: el("providerTemperature"), maxTokens: el("providerMaxTokens"), numCtx: el("providerNumCtx") };
  if (!fields.effort) return;
  const num = (input) => {
    const raw = input && input.value !== "" ? Number(input.value) : null;
    return raw !== null && Number.isFinite(raw) ? raw : null;
  };
  const save = () => {
    const tuning = { effort: fields.effort.value || "default", temperature: num(fields.temperature), maxTokens: num(fields.maxTokens), numCtx: num(fields.numCtx) };
    try {
      chrome.storage.local.set({ aiProviderTuning: tuning });
    } catch (_) {}
  };
  try {
    chrome.storage.local.get(["aiProviderTuning"], (stored) => {
      const t = (stored && stored.aiProviderTuning) || {};
      fields.effort.value = t.effort === "low" || t.effort === "high" ? t.effort : "default";
      for (const key of ["temperature", "maxTokens", "numCtx"]) {
        if (fields[key] && t[key] !== null && t[key] !== undefined) fields[key].value = String(t[key]);
      }
      if (el("providerTuningAdvanced") && ["temperature", "maxTokens", "numCtx"].some((k) => t[k] !== null && t[k] !== undefined)) {
        el("providerTuningAdvanced").open = true;
      }
    });
  } catch (_) {}
  for (const input of Object.values(fields)) if (input) input.addEventListener("change", save);
})();
