// The agent guide (server/guide.js): short topics, one source, served as MCP
// resources, as the autodom_task prompt and through code_api {guide}; the
// shipped skill file is generated from it.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { startBridge } from "./helpers/fake-bridge.mjs";
import { GUIDE_TOPIC_NAMES, GUIDE_TOPICS, GUIDE_URI, SESSION_RULE, TOPIC_LIMIT, guideIndex, guideTopic, skillFile, taskPrompt } from "../server/guide.js";

test("every topic is short enough to read when it is needed", () => {
  assert.deepEqual(GUIDE_TOPIC_NAMES, ["start", "targeting", "waits", "errors", "sessions", "incognito", "tools", "code-mode"]);
  for (const name of GUIDE_TOPIC_NAMES) {
    const text = guideTopic(name);
    assert.ok(text.length <= TOPIC_LIMIT, `${name} is ${text.length} characters`);
    assert.ok(text.startsWith(`# ${GUIDE_TOPICS[name].title}\n`));
    assert.match(guideIndex(), new RegExp(`- ${name}: `));
  }
  assert.equal(guideTopic("nope"), null);
  assert.equal(guideTopic(" START "), guideTopic("start"), "names are forgiving");
  assert.ok(taskPrompt("Book a room").length < 2900);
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
  const bridge = await startBridge(() => ({ success: true }), { AUTODOM_SESSIONS: "strict" });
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
  assert.match(bridge.instructions, /incognito:true only when the user asks/);
  const topic = (await bridge.listTools()).find((t) => t.name === "code_api").inputSchema.properties.guide.description;
  for (const text of [bridge.instructions, topic]) assert.match(text, /sessions, incognito,/);
  assert.ok(bridge.instructions.length < 1600, `instructions are ${bridge.instructions.length} characters`);
});

test("the rule about sessions is the same sentence everywhere an agent or a person reads it", async (t) => {
  assert.equal(
    SESSION_RULE,
    'Your first browser call: pass task:"2-4 words naming the work" (it names the tab group). The reply gives you a session id; ' +
      'pass session:"<id>" on every later call, including run_code and finish_session. Never use an id you were not given.',
  );
  assert.ok(guideTopic("start").includes(SESSION_RULE));
  const readme = (await readFile(new URL("../README.md", import.meta.url), "utf8")).replace(/\s+/g, " ");
  assert.ok(readme.includes(SESSION_RULE), "README");
  for (const env of [{}, { AUTODOM_CODE_MODE: "only" }, { AUTODOM_TOOLS: "full" }]) {
    const bridge = await startBridge(() => ({ success: true }), { AUTODOM_SESSIONS: "strict", ...env });
    t.after(() => bridge.stop());
    assert.ok(bridge.instructions.includes(SESSION_RULE), JSON.stringify(env));
    assert.ok(bridge.instructions.length < 1600, `instructions are ${bridge.instructions.length} characters`);
  }
  // No reply carries an id there, so nothing asks for one.
  const single = await startBridge(() => ({ success: true }));
  t.after(() => single.stop());
  assert.doesNotMatch(single.instructions, /session:"/);
  const prompt = (await single.rpc("prompts/get", { name: "autodom_task", arguments: {} })).result.messages[0].content.text;
  const resource = (await single.rpc("resources/read", { uri: `${GUIDE_URI}/start` })).result.contents[0].text;
  for (const text of [await single.call("code_api", { guide: "start" }), await single.call("code_api", { guide: "sessions" }), prompt, resource]) {
    assert.doesNotMatch(String(text), /session id|pass session|\{session\}|, session\}|, task\}/i);
  }
});

test("without session ids the guide keeps everything else, and no line about ids is left", () => {
  for (const name of GUIDE_TOPIC_NAMES) {
    const text = guideTopic(name, { single: true });
    assert.doesNotMatch(text, /SESSION_|[{,] ?(session|task)\b[}:]|\bpass an id\b|session id/, name);
    assert.ok(text.length > guideTopic(name).length * 0.6, name);
  }
  assert.match(guideTopic("start", { single: true }), /^# [^\n]+\n\n1\. navigate \{url\} /);
  assert.match(guideTopic("sessions", { single: true }), /TAB_NAVIGATED/);
});

test("the guide and docs/SESSIONS.md say what to do for every session error", async () => {
  const page = await readFile(new URL("../docs/SESSIONS.md", import.meta.url), "utf8");
  for (const code of ["SESSION_REQUIRED", "SESSION_UNKNOWN", "TAB_IN_USE", "TAB_CLOSED", "TAB_MOVED", "TAB_NAVIGATED"]) {
    assert.match(guideTopic("sessions"), new RegExp(`^- ${code}: `, "m"));
    assert.match(page, new RegExp(`^\\| \`${code}\` \\|`, "m"));
  }
  assert.match(guideTopic("errors"), /guide:"sessions"/, "the errors topic says where they are");
});

test("the shipped skill file is the guide, not a copy that drifted", async () => {
  const file = await readFile(new URL("../skills/autodom/SKILL.md", import.meta.url), "utf8");
  assert.equal(file, skillFile(), "run: node scripts/build-skill.mjs");
  assert.match(file, /^---\nname: autodom\ndescription: /);
});
