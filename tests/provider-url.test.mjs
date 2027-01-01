// A key and the page's text go to an AI provider over https, or stay on this machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { providerUrlProblem as onServer } from "../server/provider-url.js";

const ctx = { URL, console, fetch: () => assert.fail("nothing may be sent"), TextDecoder, AbortController, setTimeout, clearTimeout };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(readFileSync(new URL("../extension/background/providers.js", import.meta.url), "utf8"), ctx);
const inExtension = ctx.AutoDOMProviders.providerUrlProblem;

const OK = [
  ["https://api.openai.com/v1", true], ["https://proxy.corp.example:8443/openai", true], ["", true], [undefined, true],
  ["http://localhost:11434", false], ["http://127.0.0.1:1234/v1", true], ["http://[::1]:1234/v1", true], ["http://ai.localhost:1/v1", true], ["http://0.0.0.0:11434", false],
  // Ollama takes no key and often runs on another machine of the same network.
  ["http://192.168.1.20:11434", false], ["http://10.0.0.5:11434", false], ["http://172.20.1.1:11434", false], ["http://nas.local:11434", false], ["http://gpu-box:11434", false], ["http://[fd00::1]:11434", false],
];
const NO = [
  ["http://api.example.com/v1", true], ["http://192.168.1.20:1234/v1", true], ["http://nas.local/v1", true],
  ["http://ollama.example.com:11434", false], ["http://172.32.0.1:11434", false], ["http://8.8.8.8:11434", false],
  ["http://localhost.evil.test/v1", true], ["http://127.0.0.1.evil.test/v1", true], ["http://192.168.1.20.evil.test:11434", false],
  ["ftp://localhost/", false], ["javascript:alert(1)", true], ["api.openai.com/v1", true], ["https://", true],
];

test("which addresses are fine, with and without a key", () => {
  for (const [url, key] of OK) for (const f of [onServer, inExtension]) assert.equal(f(url, { key }), null, `${url} key=${key}`);
  for (const [url, key] of NO) for (const f of [onServer, inExtension]) assert.match(String(f(url, { key })), /https/, `${url} key=${key}`);
});

test("nothing is sent to a refused address", async () => {
  const P = ctx.AutoDOMProviders;
  for (const call of [
    () => P.callOpenAI({ apiKey: "k", baseUrl: "http://api.example.com/v1", text: "hi" }),
    () => P.callAnthropic({ apiKey: "k", baseUrl: "http://api.example.com", text: "hi" }),
    () => P.callOllama({ baseUrl: "http://ollama.example.com:11434", text: "hi" }),
  ]) {
    await assert.rejects(call, /https/);
  }
});

test("an Ollama that refuses the extension: the hint covers Firefox's address too", async () => {
  ctx.fetch = async () => ({ ok: false, status: 403, text: async () => "", headers: { get: () => "" } });
  await assert.rejects(ctx.AutoDOMProviders.callOllama({ baseUrl: "http://localhost:11434", text: "hi" }), /OLLAMA_ORIGINS="chrome-extension:\/\/\*,moz-extension:\/\/\*,http:\/\/localhost,/);
});
