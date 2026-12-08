// Chat-provider tuning: effort, temperature and token knobs. One block of
// code lives twice (the extension is a classic script, the server is ESM);
// this test keeps the two copies identical and checks what each provider is
// actually sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import * as server from "../server/provider-tuning.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const block = (src) => {
  const a = src.indexOf("// >>> provider-tuning");
  const b = src.indexOf("// <<< provider-tuning");
  assert.ok(a >= 0 && b > a, "markers present");
  // The extension copy sits inside a function: compare without indentation.
  return src.slice(a, b).split("\n").map((l) => l.trim()).join("\n");
};

function loadExtension(fetchImpl) {
  const ctx = { fetch: fetchImpl, console, AbortController, TextDecoder, TextEncoder, setTimeout, clearTimeout };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read("../extension/background/providers.js"), ctx, { filename: "providers.js" });
  return ctx.AutoDOMProviders;
}
const plain = (o) => JSON.parse(JSON.stringify(o));
const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  json: async () => body,
  clone() { return this; },
});

test("the extension and the server carry the same tuning code", () => {
  assert.equal(block(read("../extension/background/providers.js")), block(read("../server/provider-tuning.js")));
});

test("default changes nothing; low is a preset; explicit values win; nonsense is ignored", () => {
  const { resolveTuning } = server;
  assert.deepEqual(resolveTuning(null), { effort: "default", temperature: null, maxTokens: null, numCtx: null, history: 12 });
  assert.deepEqual(resolveTuning({ effort: "LOW" }), { effort: "low", temperature: 0.2, maxTokens: 2048, numCtx: 4096, history: 6 });
  assert.deepEqual(resolveTuning({ effort: "low", temperature: 0, maxTokens: 500 }), { effort: "low", temperature: 0, maxTokens: 500, numCtx: 4096, history: 6 });
  assert.deepEqual(resolveTuning({ effort: "high" }), { effort: "high", temperature: null, maxTokens: null, numCtx: null, history: 12 });
  assert.deepEqual(resolveTuning({ effort: "max", temperature: 9, maxTokens: "lots", numCtx: -1 }), resolveTuning(null));
  assert.deepEqual(server.tuningFromEnv({ AUTODOM_PROVIDER_EFFORT: "low", AUTODOM_PROVIDER_TEMPERATURE: "0.7", AUTODOM_OLLAMA_NUM_CTX: "16384" }),
    { effort: "low", temperature: 0.7, maxTokens: 2048, numCtx: 16384, history: 6 });
});

test("what each provider is sent", () => {
  const { resolveTuning, applyOpenAiTuning, applyAnthropicTuning, applyOllamaTuning } = server;
  const none = resolveTuning(null);
  const low = resolveTuning({ effort: "low" });
  const high = resolveTuning({ effort: "high" });
  // Default: the request is what it was.
  assert.deepEqual(applyOpenAiTuning({ model: "gpt-4.1-mini", max_tokens: 10000 }, none, "gpt-4.1-mini"), { model: "gpt-4.1-mini", max_tokens: 10000 });
  assert.deepEqual(applyAnthropicTuning({ max_tokens: 10000 }, none), { max_tokens: 10000 });
  assert.deepEqual(applyOllamaTuning({ options: { num_ctx: 8192 } }, none), { options: { num_ctx: 8192 } });
  assert.deepEqual(applyOllamaTuning({ stream: false }, none), { stream: false });
  // Low.
  assert.deepEqual(applyOpenAiTuning({ max_tokens: 10000 }, low, "gpt-4.1-mini"), { max_tokens: 2048, temperature: 0.2 });
  assert.deepEqual(applyOpenAiTuning({ max_tokens: 10000 }, low, "deepseek-chat"), { max_tokens: 2048, temperature: 0.2 });
  assert.deepEqual(applyOllamaTuning({ options: { num_ctx: 8192 } }, low), { options: { num_ctx: 4096, temperature: 0.2, num_predict: 2048 } });
  // Reasoning models take reasoning_effort and max_completion_tokens, never temperature.
  assert.deepEqual(applyOpenAiTuning({ max_tokens: 10000 }, low, "gpt-5-mini"), { max_completion_tokens: 2048, reasoning_effort: "low" });
  assert.deepEqual(applyOpenAiTuning({ max_tokens: 10000 }, high, "o4-mini"), { max_completion_tokens: 10000, reasoning_effort: "high" });
  assert.deepEqual(applyOpenAiTuning({ max_tokens: 10000 }, none, "o3"), { max_completion_tokens: 10000 });
  // Claude: effort and the token cap; temperature is never sent, whatever the settings say.
  assert.deepEqual(applyAnthropicTuning({ max_tokens: 10000 }, low), { max_tokens: 2048, output_config: { effort: "low" } });
  assert.deepEqual(applyAnthropicTuning({ max_tokens: 10000 }, resolveTuning({ effort: "high", temperature: 1.5 })), { max_tokens: 10000, output_config: { effort: "high" } });
});

test("a knob the model rejects by name is dropped for one retry; other errors are not retried", () => {
  const { retryWithoutRejectedTuning: retry } = server;
  assert.deepEqual(retry("Unsupported parameter: 'temperature' is not supported with this model.", { model: "x", temperature: 0.2, max_tokens: 5 }), { model: "x", max_tokens: 5 });
  assert.deepEqual(retry("output_config.effort: Extra inputs are not permitted", { max_tokens: 5, output_config: { effort: "low" } }), { max_tokens: 5 });
  assert.deepEqual(retry("Unknown parameter: reasoning_effort", { reasoning_effort: "low", max_completion_tokens: 9 }), { max_completion_tokens: 9 });
  assert.deepEqual(retry("Unrecognized request argument supplied: max_completion_tokens", { max_completion_tokens: 9 }), { max_tokens: 9 });
  assert.equal(retry("Invalid API key", { temperature: 0.2 }), null);
  assert.equal(retry("temperature must be a number", { max_tokens: 5 }), null, "nothing of ours to drop");
});

test("extension requests: the user's settings reach each provider, and a rejected knob is retried once without it", async () => {
  const sent = [];
  let rejectTemperature = true;
  const P = loadExtension(async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push({ url, body });
    if (rejectTemperature && "temperature" in body) return jsonResponse(400, { error: { message: "Unsupported parameter: 'temperature'" } });
    if (url.includes("/v1/messages")) return jsonResponse(200, { content: [{ type: "text", text: "hi" }] });
    if (url.includes("/api/chat")) return jsonResponse(200, { message: { content: "hi" } });
    return jsonResponse(200, { choices: [{ message: { content: "hi" } }] });
  });
  P.setTuningSource(() => ({ effort: "low" }));
  const history = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` }));

  await P.callOpenAI({ apiKey: "k", model: "gpt-4.1-mini", text: "hello", conversationHistory: history });
  assert.equal(sent.length, 2, "one retry");
  assert.equal(sent[0].body.temperature, 0.2);
  assert.equal("temperature" in sent[1].body, false);
  assert.equal(sent[1].body.max_tokens, 2048);
  // system + the last 6 of the history (+ the new message when it is not already the last)
  assert.ok(sent[0].body.messages.length <= 8, `history is cut on low (${sent[0].body.messages.length} messages)`);

  sent.length = 0;
  rejectTemperature = false;
  await P.callAnthropic({ apiKey: "k", model: "claude-opus-5-5", text: "hello", conversationHistory: history });
  assert.equal(sent.length, 1);
  assert.deepEqual(plain(sent[0].body.output_config), { effort: "low" });
  assert.equal(sent[0].body.max_tokens, 2048);
  assert.equal("temperature" in sent[0].body, false, "Claude is never sent a temperature");
  assert.equal(sent[0].body.messages.length, 7, "the last 6 of the history, then the new message");

  sent.length = 0;
  await P.callOllama({ model: "llama3.2", text: "hello" });
  assert.deepEqual(plain(sent[0].body.options), { num_ctx: 4096, temperature: 0.2, num_predict: 2048 });

  // Default settings: exactly what was sent before this feature existed.
  sent.length = 0;
  P.setTuningSource(() => null);
  await P.callOpenAI({ apiKey: "k", model: "gpt-4.1-mini", text: "hello" });
  await P.callAnthropic({ apiKey: "k", model: "claude-opus-5-5", text: "hello" });
  await P.callOllama({ model: "llama3.2", text: "hello" });
  assert.equal(sent[0].body.max_tokens, 10000);
  assert.equal("temperature" in sent[0].body, false);
  assert.equal(sent[1].body.max_tokens, 10000);
  assert.equal("output_config" in sent[1].body, false);
  assert.deepEqual(plain(sent[2].body.options), { num_ctx: 8192 });
});
