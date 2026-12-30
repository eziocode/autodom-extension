// The agent guide (server/guide.js): short topics, one source, served as MCP
// resources, as the autodom_task prompt and through code_api {guide}; the
// shipped skill file is generated from it.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { startBridge } from "./helpers/fake-bridge.mjs";
import { GUIDE_TOPIC_NAMES, GUIDE_TOPICS, GUIDE_URI, TOPIC_LIMIT, guideIndex, guideTopic, skillFile, taskPrompt } from "../server/guide.js";

test("every topic is short enough to read when it is needed", () => {
  assert.deepEqual(GUIDE_TOPIC_NAMES, ["start", "targeting", "waits", "errors", "tools", "code-mode"]);
  for (const name of GUIDE_TOPIC_NAMES) {
    const text = guideTopic(name);
    assert.ok(text.length <= TOPIC_LIMIT, `${name} is ${text.length} characters`);
    assert.ok(text.startsWith(`# ${GUIDE_TOPICS[name].title}\n`));
    assert.match(guideIndex(), new RegExp(`- ${name}: `));
  }
  assert.equal(guideTopic("nope"), null);
  assert.equal(guideTopic(" START "), guideTopic("start"), "names are forgiving");
  assert.ok(taskPrompt("Book a room").length < 2600);
  assert.match(taskPrompt("Book a room"), /Task: Book a room$/);
  assert.doesNotMatch(taskPrompt(""), /Task:/);
});

test("the guide names only tools that exist, and the lean ones without use_tool", async (t) => {
  const bridge = await startBridge(() => ({ success: true }));
  t.after(() => bridge.stop());
  const lean = new Set(await bridge.tools());
  const full = await startBridge(() => ({ success: true }), { AUTODOM_TOOLS: "full" });
  t.after(() => full.stop());
  const every = new Set(await full.tools());
  const all = GUIDE_TOPIC_NAMES.map(guideTopic).join("\n");
  // tool-shaped words: snake_case names, and autodom.<tool> in the script example
  const named = new Set([...all.matchAll(/\b([a-z]+(?:_[a-z]+)+)\b/g)].map((m) => m[1]));
  const notTools = new Set(["page_changes", "code_api"]);
  for (const name of named) {
    if (notTools.has(name) && !every.has(name)) continue;
    assert.ok(every.has(name), `${name} is named in the guide but is not a tool`);
  }
  // What "start" tells an agent to call must be in the list it actually has.
  for (const m of guideTopic("start").matchAll(/\b([a-z]+(?:_[a-z]+)+)\b/g)) {
    if (m[1] !== "page_changes") assert.ok(lean.has(m[1]), `${m[1]} is in the basic loop but not in the lean list`);
  }
});

test("served three ways: resources, the autodom_task prompt, and code_api {guide}", async (t) => {
  const bridge = await startBridge(() => ({ success: true }));
  t.after(() => bridge.stop());

  const listed = (await bridge.rpc("resources/list", {})).result.resources.map((r) => r.uri);
  assert.ok(listed.includes(GUIDE_URI));
  for (const name of GUIDE_TOPIC_NAMES) assert.ok(listed.includes(`${GUIDE_URI}/${name}`), name);
  const read = await bridge.rpc("resources/read", { uri: `${GUIDE_URI}/errors` });
  assert.equal(read.result.contents[0].text, guideTopic("errors"));
  assert.equal((await bridge.rpc("resources/read", { uri: GUIDE_URI })).result.contents[0].text, guideIndex());

  const prompts = (await bridge.rpc("prompts/list", {})).result.prompts;
  assert.deepEqual(prompts.map((p) => p.name), ["autodom_task"]);
  const got = await bridge.rpc("prompts/get", { name: "autodom_task", arguments: { task: "Find the cheapest flight" } });
  assert.equal(got.result.messages[0].content.text, taskPrompt("Find the cheapest flight"));

  assert.equal(await bridge.call("code_api", { guide: "waits" }), guideTopic("waits"));
  assert.equal(await bridge.call("code_api", { guide: "?" }), guideIndex(), "an unknown topic answers with the list");
  assert.match(String(await bridge.call("code_api", {})), /autodom\./, "no guide argument: the API, as before");

  assert.match(bridge.instructions, /code_api \{guide:"start"\}/);
  assert.ok(bridge.instructions.length < 1300, `instructions are ${bridge.instructions.length} characters`);
});

test("the shipped skill file is the guide, not a copy that drifted", async () => {
  const file = await readFile(new URL("../skills/autodom/SKILL.md", import.meta.url), "utf8");
  assert.equal(file, skillFile(), "run: node scripts/build-skill.mjs");
  assert.match(file, /^---\nname: autodom\ndescription: /);
});
