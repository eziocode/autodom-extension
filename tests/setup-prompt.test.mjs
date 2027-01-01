// The questions of `autodom setup` (server/setup/prompt.js) with streams in place of a terminal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { createPrompt } from "../server/setup/prompt.js";

const UP = "\x1b[A";
const DOWN = "\x1b[B";

function terminal({ raw = true, columns = 80, rows = 40 } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const modes = [];
  if (raw) Object.assign(input, { isTTY: true, setRawMode: (on) => modes.push(on) });
  Object.assign(output, { isTTY: true, columns, rows });
  let text = "";
  output.on("data", (d) => (text += d));
  const keys = async (...list) => {
    for (const k of list) {
      await new Promise((r) => setImmediate(r));
      input.write(k);
    }
  };
  return { prompt: createPrompt({ input, output, env: {} }), input, keys, modes, text: () => text };
}
const items = () => [{ label: "Chrome", checked: true }, { label: "Edge" }, { label: "Firefox", hint: "found" }];

test("space switches, arrows move and wrap, enter takes what is ticked", async () => {
  const t = terminal();
  void t.keys(" ", DOWN, " ", DOWN, DOWN, UP, " ", "\r");
  assert.deepEqual(await t.prompt.checkbox("Browsers", items()), [1, 2]);
  assert.deepEqual(t.modes, [true, false], "the terminal is given back");
  assert.match(t.text(), /Browsers: Edge, Firefox\n$/);
});

test("a ticks all, and once more none; several keys may come at once", async () => {
  const t = terminal();
  void t.keys("a\r");
  assert.deepEqual(await t.prompt.checkbox("Browsers", items()), [0, 1, 2]);
  void t.keys("aa\n");
  assert.deepEqual(await t.prompt.checkbox("Browsers", items()), []);
  assert.match(t.text(), /Browsers: none\n$/);
});

test("Ctrl-C, Ctrl-D and a closed terminal are no answer", async () => {
  for (const end of ["\x03", "\x04", null]) {
    for (const ask of [(p) => p.checkbox("B", items()), (p) => p.confirm("Go on?"), (p) => p.wait("…")]) {
      const t = terminal();
      const answer = ask(t.prompt);
      if (end) void t.keys(end);
      else setImmediate(() => t.input.end());
      assert.equal(await answer, null);
      assert.equal(t.modes.at(-1), false);
    }
  }
});

test("yes or no, with what Enter means", async () => {
  for (const [key, def, want] of [["\r", true, true], ["\r", false, false], ["y", false, true], ["N", true, false]]) {
    const t = terminal();
    void t.keys("x", key);
    assert.equal(await t.prompt.confirm("Go on?", def), want);
    assert.ok(t.text().includes(def ? "[Y/n]" : "[y/N]"));
  }
});

test("waiting ends with Enter, with s, or by itself", async () => {
  const t = terminal();
  void t.keys("\r");
  assert.equal(await t.prompt.wait("Enter when done"), "done");
  void t.keys("s");
  assert.equal(await t.prompt.wait("Enter when done"), "skip");
  assert.equal(await t.prompt.wait("Enter when done", new Promise((r) => setTimeout(r, 5))), "until");
  void t.keys("\r");
  assert.equal(await t.prompt.wait("Enter when done"), "done", "and the next one works");
});

test("without raw mode, or in a window too low for the list, numbers are typed", async () => {
  for (const o of [{ raw: false }, { rows: 5 }]) {
    const t = terminal(o);
    void t.keys("1 3\n", "9\n", "\n");
    assert.deepEqual(await t.prompt.checkbox("Browsers", items()), [2]);
    assert.match(t.text(), /1\. \[x\] Chrome/);
    assert.match(t.text(), /from 1 to 3/);
    void t.keys("a\n\n");
    assert.deepEqual(await t.prompt.checkbox("Browsers", items()), [0, 1, 2], "two lines at once");
    void t.keys("no\n");
    assert.equal(await t.prompt.confirm("Go on?"), false);
    void t.keys("s\n");
    assert.equal(await t.prompt.wait("…"), "skip");
  }
});

test("a long line is cut, so that the list is drawn in place", async () => {
  const t = terminal({ columns: 30 });
  void t.keys(DOWN, "\r");
  await t.prompt.checkbox("B", [{ label: "x".repeat(60) }, { label: "y" }]);
  for (const line of t.text().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n")) assert.ok(line.length < 30, line);
});

test("one of several: the first is suggested, arrows move, numbers where keys cannot be read", async () => {
  const some = [{ label: "signed" }, { label: "dev", hint: "until a restart" }];
  const t = terminal();
  void t.keys("\r");
  assert.equal(await t.prompt.select("Which?", some), 0);
  void t.keys(DOWN, "\r");
  assert.equal(await t.prompt.select("Which?", some), 1);
  assert.match(t.text(), /Which\? dev\n$/);
  void t.keys("\x03");
  assert.equal(await t.prompt.select("Which?", some), null);
  const typed = terminal({ raw: false });
  void typed.keys("7\n", "2\n");
  assert.equal(await typed.prompt.select("Which?", some), 1);
  assert.match(typed.text(), /from 1 to 2/);
  void typed.keys("\n");
  assert.equal(await typed.prompt.select("Which?", some), 0);
});
