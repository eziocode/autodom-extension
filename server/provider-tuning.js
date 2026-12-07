// Effort, temperature and token knobs for the chat providers the bridge
// calls itself (server side of the chat panel). The block below is a copy of
// the one in extension/background/providers.js: the extension is a classic
// script and cannot import this file, so the two are kept identical by
// tests/provider-tuning.test.mjs instead of by a build step.
//
// On the server the knobs come from the environment:
//   AUTODOM_PROVIDER_EFFORT       low | high (anything else: default)
//   AUTODOM_PROVIDER_TEMPERATURE  0-2
//   AUTODOM_PROVIDER_MAX_TOKENS   max output tokens
//   AUTODOM_OLLAMA_NUM_CTX        Ollama context window

// >>> provider-tuning (kept identical in extension/background/providers.js and
// server/provider-tuning.js; tests/provider-tuning.test.mjs compares them)
//
// How hard the chat model works: effort (low | default | high), temperature,
// max output tokens and, for Ollama, the context window. "default" sends
// nothing new, so a request is byte-for-byte what it was before.
//
// Per provider:
//   OpenAI-compatible  temperature; for reasoning models (o1/o3/o4/gpt-5...)
//                      reasoning_effort and max_completion_tokens instead,
//                      since those reject temperature and max_tokens
//   Anthropic          output_config.effort only. Current Claude models
//                      reject temperature/top_p/top_k, so none is ever sent
//   Ollama             options.temperature, num_ctx, num_predict
const TUNING_LOW = Object.freeze({ temperature: 0.2, maxTokens: 2048, numCtx: 4096, history: 6 });
const TUNING_HISTORY = 12;

function _tuningNumber(value, min, max) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

// settings: { effort, temperature, maxTokens, numCtx } as stored or from env.
function resolveTuning(settings) {
  const s = settings && typeof settings === "object" ? settings : {};
  const raw = String(s.effort == null ? "" : s.effort).trim().toLowerCase();
  const effort = raw === "low" || raw === "high" ? raw : "default";
  const preset = effort === "low" ? TUNING_LOW : {};
  const pick = (own, fromPreset) => (own !== null ? own : fromPreset === undefined ? null : fromPreset);
  const maxTokens = _tuningNumber(s.maxTokens, 16, 200000);
  const numCtx = _tuningNumber(s.numCtx, 512, 2000000);
  return {
    effort,
    temperature: pick(_tuningNumber(s.temperature, 0, 2), preset.temperature),
    maxTokens: pick(maxTokens === null ? null : Math.round(maxTokens), preset.maxTokens),
    numCtx: pick(numCtx === null ? null : Math.round(numCtx), preset.numCtx),
    history: preset.history || TUNING_HISTORY,
  };
}

function isOpenAiReasoningModel(model) {
  return /^(o\d|gpt-5)/i.test(String(model || "").trim());
}

function applyOpenAiTuning(body, tuning, model) {
  const t = tuning || resolveTuning(null);
  if (isOpenAiReasoningModel(model)) {
    const cap = t.maxTokens !== null ? t.maxTokens : body.max_tokens;
    delete body.max_tokens;
    if (cap != null) body.max_completion_tokens = cap;
    if (t.effort !== "default") body.reasoning_effort = t.effort;
    return body;
  }
  if (t.maxTokens !== null) body.max_tokens = t.maxTokens;
  if (t.temperature !== null) body.temperature = t.temperature;
  return body;
}

function applyAnthropicTuning(body, tuning) {
  const t = tuning || resolveTuning(null);
  if (t.maxTokens !== null) body.max_tokens = t.maxTokens;
  if (t.effort !== "default") body.output_config = { ...(body.output_config || {}), effort: t.effort };
  return body;
}

function applyOllamaTuning(body, tuning) {
  const t = tuning || resolveTuning(null);
  const options = { ...(body.options || {}) };
  if (t.numCtx !== null) options.num_ctx = t.numCtx;
  if (t.temperature !== null) options.temperature = t.temperature;
  if (t.maxTokens !== null) options.num_predict = t.maxTokens;
  if (Object.keys(options).length) body.options = options;
  return body;
}

// A model that does not take one of the knobs answers 400 and names it. The
// request is then worth one more try without that knob: returns the body to
// retry with, or null when the error is about something else.
function retryWithoutRejectedTuning(errorText, body) {
  const text = String(errorText || "");
  const next = { ...body };
  let changed = false;
  if (/temperature/i.test(text) && "temperature" in next) {
    delete next.temperature;
    changed = true;
  }
  if (/reasoning_effort/i.test(text) && "reasoning_effort" in next) {
    delete next.reasoning_effort;
    changed = true;
  }
  if (/output_config|effort/i.test(text) && next.output_config && "effort" in next.output_config) {
    const { effort, ...rest } = next.output_config;
    if (Object.keys(rest).length) next.output_config = rest;
    else delete next.output_config;
    changed = true;
  }
  if (/max_completion_tokens/i.test(text) && "max_completion_tokens" in next) {
    next.max_tokens = next.max_completion_tokens;
    delete next.max_completion_tokens;
    changed = true;
  }
  return changed ? next : null;
}
// <<< provider-tuning

export function tuningFromEnv(env = process.env) {
  return resolveTuning({
    effort: env.AUTODOM_PROVIDER_EFFORT,
    temperature: env.AUTODOM_PROVIDER_TEMPERATURE,
    maxTokens: env.AUTODOM_PROVIDER_MAX_TOKENS,
    numCtx: env.AUTODOM_OLLAMA_NUM_CTX,
  });
}

export {
  TUNING_LOW,
  resolveTuning,
  isOpenAiReasoningModel,
  applyOpenAiTuning,
  applyAnthropicTuning,
  applyOllamaTuning,
  retryWithoutRejectedTuning,
};
