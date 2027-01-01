// The text of client settings files (server/setup/config-text.js): one entry is read, put in or
// taken out, and every other character stays. Pure: no files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { jetbrains, json, toml, Unreadable } from "../server/setup/config-text.js";

const SECRET = "ghp_neverPrintThis";
const line = (fn) => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof Unreadable, String(err.stack));
    assert.ok(!err.message.includes(SECRET) && !err.message.includes("neverPrint"), err.message);
    return err.line;
  }
  return assert.fail("it was read");
};
const entry = { command: "autodom" };

test("JSON: a new entry changes nothing else, whatever the file looks like", () => {
  const files = {
    "two spaces": ['{\n  "a": 1,\n  "mcpServers": {\n    "x": { "command": "y" }\n  }\n}\n', '{\n  "a": 1,\n  "mcpServers": {\n    "x": { "command": "y" },\n    "autodom": {\n      "command": "autodom"\n    }\n  }\n}\n'],
    tabs: ['{\n\t"mcpServers": {}\n}', '{\n\t"mcpServers": {\n\t\t"autodom": {\n\t\t\t"command": "autodom"\n\t\t}\n\t}\n}'],
    "one line": ['{"big":12345678901234567890,"mcpServers":{"x":{"command":"y"}}}', '{"big":12345678901234567890,"mcpServers":{"x":{"command":"y"},"autodom":{"command":"autodom"}}}'],
    "no servers yet": ['{\n    "b": [1,  2]\n}\n', '{\n    "b": [1,  2],\n    "mcpServers": {\n        "autodom": {\n            "command": "autodom"\n        }\n    }\n}\n'],
    "Windows line ends and a BOM": ['\uFEFF{\r\n  "b": 1\r\n}\r\n', '\uFEFF{\r\n  "b": 1,\r\n  "mcpServers": {\r\n    "autodom": {\r\n      "command": "autodom"\r\n    }\r\n  }\r\n}\r\n'],
    "an empty object": ["{}\n", '{\n  "mcpServers": {\n    "autodom": {\n      "command": "autodom"\n    }\n  }\n}\n'],
    "no text": ["", '{\n  "mcpServers": {\n    "autodom": {\n      "command": "autodom"\n    }\n  }\n}\n'],
  };
  for (const [name, [before, after]] of Object.entries(files)) {
    const got = json.set(before, ["mcpServers", "autodom"], entry);
    assert.equal(got, after, name);
    assert.equal(json.set(got, ["mcpServers", "autodom"], entry), got, `${name}: again`);
  }
  assert.equal(json.set(null, ["mcpServers", "autodom"], entry), files["no text"][1]);
});

test("JSON: taking an entry out leaves the others as they were", () => {
  const base = '{\n  "mcpServers": {\n    "a": { "k":  1 },\n    "autodom": {},\n    "z": 2\n  }\n}\n';
  const out = (key) => json.remove(base, ["mcpServers", key]);
  assert.equal(out("autodom"), '{\n  "mcpServers": {\n    "a": { "k":  1 },\n    "z": 2\n  }\n}\n');
  assert.equal(out("a"), '{\n  "mcpServers": {\n    "autodom": {},\n    "z": 2\n  }\n}\n');
  assert.equal(out("z"), '{\n  "mcpServers": {\n    "a": { "k":  1 },\n    "autodom": {}\n  }\n}\n');
  assert.equal(out("gone"), base);
  assert.equal(json.remove('{"mcpServers":{"autodom":{}}}', ["mcpServers", "autodom"]), '{"mcpServers":{}}');
  for (const before of ['{\n  "mcpServers": {\n    "x": 1\n  }\n}', '{"mcpServers":{"x":1}}']) {
    assert.equal(json.remove(json.set(before, ["mcpServers", "autodom"], entry), ["mcpServers", "autodom"]), before);
  }
});

test("JSON that cannot be read is named by its line only", () => {
  assert.equal(line(() => json.parse(`{\n  // note\n  "a": "${SECRET}"\n}`)), 2);
  assert.equal(line(() => json.parse(`{\n  "a": "${SECRET}",\n}`)), 3);
  assert.equal(line(() => json.parse(`{\n  "a": "${SECRET}\n}`)), 2);
  assert.equal(line(() => json.parse(`{\n  "a": ${SECRET}\n}`)), 2);
  assert.equal(line(() => json.parse("[]")), 1);
  assert.equal(line(() => json.parse("{} {}")), 1);
  assert.equal(line(() => json.set('{\n  "mcpServers": []\n}', ["mcpServers", "autodom"], entry)), 2);
});

test("TOML: a table is added at the end and taken out again", () => {
  for (const before of ['model = "o4"\n\n[mcp_servers.x]\ncommand = "y"\n', "# mine\r\na = 1\r\n", "a = 1", ""]) {
    const text = toml.set(before, "autodom", { command: "cmd", args: ["/c", "autodom"] });
    assert.ok(text.startsWith(before), JSON.stringify(text));
    assert.deepEqual(toml.servers(text).find((s) => s.name === "autodom").value, { command: "cmd", args: ["/c", "autodom"] });
    assert.equal(/\n$/.test(text), /\n$|^$/.test(before), "the end of the file");
    assert.equal(toml.remove(text, "autodom"), before);
  }
});

test("TOML: only command and args of the entry are replaced, and its own tables go with it", () => {
  const before = '[mcp_servers.autodom] # mine\n  command = "node" # old\n  args = [\n    "/a", # one\n  ]\nenabled = true\n[mcp_servers.autodom.env]\nA = "b"\n\n[other]\nk = """\n[mcp_servers.fake]\n"""\n';
  assert.deepEqual(toml.servers(before).map((s) => s.name), ["autodom"]);
  const after = toml.set(before, "autodom", { command: "autodom" });
  assert.equal(after, '[mcp_servers.autodom] # mine\n  command = "autodom" # old\nenabled = true\n[mcp_servers.autodom.env]\nA = "b"\n\n[other]\nk = """\n[mcp_servers.fake]\n"""\n');
  assert.match(toml.set(after, "autodom", { command: "autodom", args: ["--port", "9"] }), /command = "autodom" # old\n {2}args = \["--port", "9"\]\nenabled/);
  assert.equal(toml.remove(before, "autodom"), '[other]\nk = """\n[mcp_servers.fake]\n"""\n');
});

test("TOML that is broken, or written in a form setup does not edit, is named by its line only", () => {
  assert.equal(line(() => toml.servers(`a = 1\nb = "${SECRET}\n`)), 2);
  assert.equal(line(() => toml.servers(`a = 1\n${SECRET}\n`)), 2);
  assert.equal(line(() => toml.servers("a = [1,\n2\n")), 3);
  assert.equal(line(() => toml.servers("[a\n")), 1);
  assert.equal(line(() => toml.servers("a = 1 2\n")), 1);
  const inline = `x = 1\nmcp_servers = { autodom = { command = "${SECRET}" } }\n`;
  assert.equal(toml.servers(inline)[0].name, "autodom");
  assert.equal(line(() => toml.set(inline, "autodom", entry)), 2);
  assert.equal(line(() => toml.remove(inline, "autodom")), 2);
  assert.equal(line(() => toml.set('[mcp_servers]\nautodom.command = "x"\n', "autodom", entry)), 2);
  for (const good of ["d = 1979-05-27 07:32:00\n", "a.b = { c = [1, 2], d = 'x' }\n[[t]]\n\"q r\" = -1.5e3\n", "s = '''\na'''\n"]) toml.servers(good);
});

const STORE = `<application>
  <component name="McpToolsStoreService">
    <option name="other" value="keep" />
    <option name="servers" value="[{&quot;name&quot;:&quot;x&quot;,&quot;url&quot;:&quot;http://a?b&amp;c&quot;}]" />
  </component>
  <component name="Else"><x /></component>
</application>
`;

test("JetBrains: the store keeps its other options and components", () => {
  const added = jetbrains.setServer(STORE, "autodom", entry);
  assert.match(added, /<option name="other" value="keep" \/>/);
  assert.match(added, /<component name="Else"><x \/><\/component>/);
  assert.deepEqual(jetbrains.servers(added).map((s) => s.name), ["x", "autodom"]);
  assert.deepEqual(jetbrains.servers(added)[1].value, { name: "autodom", transport: { type: "stdio", command: "autodom", args: [] } });
  assert.equal(jetbrains.removeServer(added, "autodom"), STORE);
  for (const before of [null, "", "<application />", '<application>\n  <component name="Else" />\n</application>\n', '<application>\n  <component name="McpToolsStoreService" />\n</application>\n', '<application>\n  <component name="McpToolsStoreService">\n    <option name="o" value="1" />\n  </component>\n</application>\n']) {
    const text = jetbrains.setServer(before, "autodom", entry);
    assert.deepEqual(jetbrains.servers(text).map((s) => s.name), ["autodom"], String(before));
    if (before?.includes("Else")) assert.match(text, /<component name="Else" \/>/);
  }
});

test("JetBrains: the list of switched-on servers", () => {
  for (const before of [null, '<application><component name="McpApplicationServerCommands" /></application>\n', '<application>\n  <component name="McpApplicationServerCommands" modifiable="true">\n    <commands />\n    <urls><a /></urls>\n  </component>\n</application>\n']) {
    const text = jetbrains.enable(before, "autodom");
    assert.equal(jetbrains.enabled(text, "autodom"), true, text);
    assert.equal(jetbrains.enable(text, "autodom"), text);
    if (before?.includes("urls")) assert.match(text, /<urls><a \/><\/urls>/);
    assert.equal(jetbrains.enabled(jetbrains.disable(text, "autodom"), "autodom"), null);
  }
  const off = jetbrains.enable(null, "autodom").replace('"enabled" value="true"', '"enabled" value="false"');
  assert.equal(jetbrains.enabled(off, "autodom"), false);
  assert.equal(jetbrains.enable(off, "autodom"), off, "the user's own switch");
});

test("JetBrains: a store that cannot be read is named by its line only", () => {
  assert.equal(line(() => jetbrains.servers(STORE.replace("[{", `${SECRET}[{`))), 4);
  assert.equal(line(() => jetbrains.setServer(`<html>${SECRET}</html>`, "autodom", entry)), 1);
  assert.equal(line(() => jetbrains.setServer(STORE.replace(/value="\[/, "value='["), "autodom", entry)), 4);
});

test("JetBrains: other entries keep every character, big numbers and odd escapes too", () => {
  const other = '{&quot;name&quot;:&quot;x&quot;,&quot;n&quot;:12345678901234567890, &quot;f&quot;:1.0,&quot;q&quot;:&quot;it&apos;s&#33;&quot;}';
  const text = `<application>\n  <component name="McpToolsStoreService">\n    <option name="servers" value="[${other}]" />\n  </component>\n</application>\n`;
  const added = jetbrains.setServer(text, "autodom", entry);
  assert.ok(added.includes(`[${other},{`), added);
  assert.equal(jetbrains.removeServer(added, "autodom"), text);
  const again = jetbrains.setServer(added, "autodom", { command: "autodom", args: ["--port", "9"] });
  assert.ok(again.includes(other));
  assert.deepEqual(jetbrains.servers(again)[1].value.transport.args, ["--port", "9"]);
  const first = jetbrains.setServer(text.replace(`[${other}]`, "[]"), "autodom", entry);
  assert.deepEqual(jetbrains.servers(first).length, 1);
});
