// "open <address>" in the chat: the server and the side panel each open a page without a model.
// Only when the sentence is one address and nothing else, or a wish for a window they understand
// completely. What the user says besides never becomes part of an address.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startBridge } from "./helpers/fake-bridge.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const code = (path) => /^( *)function openRequest\(text\) \{\n[\s\S]*?\n\1\}/m.exec(read(path))?.[0].replace(/^ {2}(?= *)/gm, (s) => (path.startsWith("server") ? s : ""));

// [sentence, address, incognito]
const OPENS = [
  ["go to a.test", "https://a.test"],
  ["open incognito-mode.com", "https://incognito-mode.com"],
  ["open https://a.test/incognito", "https://a.test/incognito"],
  ["navigate to httpbin.org/get?a=1", "https://httpbin.org/get?a=1"],
  ["open localhost:3000/x", "https://localhost:3000/x"],
  ["Open a.test please", "https://a.test"],
  ["open a.test/screenshot", "https://a.test/screenshot"],
  ["open https://a.test/ in incognito", "https://a.test/", true],
  ["Open a.test in a private window.", "https://a.test", true],
  ["go to a.test/in in an InPrivate tab", "https://a.test/in", true],
  ["open https://a.test/ in incognito please", "https://a.test/", true],
  ["open https://a.test/ in a new incognito window", "https://a.test/", true],
  ["open https://a.test/ in private browsing", "https://a.test/", true],
  ["open a.test in the normal window", "https://a.test", false],
];
const HANDED_ON = [
  "open https://a.test/ incognito",
  "open https://a.test/ in an incognito window and click Login",
  "open https://a.test/ im Inkognito-Fenster",
  "open https://a.test/ en modo incognito",
  "open https://a.test/ but not in incognito",
  "open a.test, not in private mode",
  "open the article How to stay hidden in private",
  "open a.test and scroll down",
  "open a.test b.test",
  "open the article and take a screenshot",
  "open incognito",
  "open the menu",
];
const NOT_OPEN = ["what is incognito"];

test("one address, alone or with a wish that is understood completely; the panel and the server have the same rule", () => {
  assert.ok(code("server/index.js"));
  assert.equal(code("extension/content/chat-panel.js"), code("server/index.js"));
  const openRequest = new Function(`${code("server/index.js")}; return openRequest;`)();
  for (const [text, url, incognito] of OPENS) assert.deepEqual({ ...openRequest(text) }, { url, ...(incognito !== undefined && { incognito, incognitoReason: "user asked" }) }, text);
  for (const text of HANDED_ON) assert.equal(openRequest(text), false, text);
  for (const text of NOT_OPEN) assert.equal(openRequest(text), null, text);
});

test("the server opens those, and does nothing in the browser for the others", async (t) => {
  const bridge = await startBridge(({ params }) => ({ success: true, url: params.url, __private: false }), { AUTODOM_AUDIT: "0" });
  t.after(() => bridge.stop());
  let id = 0;
  const ask = (text) => bridge.send({ type: "AI_CHAT_REQUEST", id: ++id, text, context: {}, conversationHistory: [] });
  const acted = () => bridge.frames.filter((f) => ["navigate", "scroll", "take_screenshot"].includes(f.tool));
  for (const [text, url, incognito] of OPENS) {
    const before = acted().length;
    ask(text);
    for (let i = 0; i < 100 && acted().length === before; i++) await new Promise((r) => setTimeout(r, 20));
    const { params } = acted().at(-1);
    assert.deepEqual([acted().length, params.url, params.incognito, params.incognitoReason], [before + 1, url, incognito, incognito === undefined ? undefined : "user asked"], text);
  }
  const before = acted().length;
  for (const text of [...HANDED_ON, ...NOT_OPEN]) ask(text);
  await new Promise((r) => setTimeout(r, 800));
  assert.deepEqual(acted().slice(before).map((f) => f.params), []);
});

test("the others go to the model of the chat, word for word", { skip: process.platform === "win32" }, async (t) => {
  const bridge = await startBridge(({ params }) => ({ success: true, url: params.url, __private: false }), { AUTODOM_AUDIT: "0" });
  t.after(() => bridge.stop());
  const dir = join(bridge.home, "cli");
  mkdirSync(dir);
  const cli = join(dir, "cli.cjs");
  writeFileSync(cli, `#!${process.execPath}\nconst fs = require("fs"); fs.writeFileSync(${JSON.stringify(dir)} + "/prompt-" + process.pid, fs.readFileSync(0)); console.log('{"done":true,"steps":[]}');`, { mode: 0o755 });
  let id = 0;
  for (const text of HANDED_ON) {
    const mine = ++id;
    const reply = new Promise((r) => bridge.ws.on("message", (data) => { const m = JSON.parse(String(data)); if (m.type === "AI_CHAT_RESPONSE" && m.id === mine) r(m); }));
    bridge.send({ type: "AI_CHAT_REQUEST", id: mine, text, context: {}, conversationHistory: [], provider: "cli", providerConfig: { provider: "cli", cliKind: "custom", cliBinary: cli } });
    await reply;
    assert.ok(readdirSync(dir).filter((f) => f.startsWith("prompt-")).some((f) => readFileSync(join(dir, f), "utf8").includes(text)), text);
  }
  assert.equal(bridge.frames.filter((f) => f.tool === "navigate").length, 0);
});
