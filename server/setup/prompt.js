// The questions of `autodom setup`: a list with boxes to tick, one of several, yes or no, and "press Enter when done".
// The streams are given, so tests use their own. Where the terminal cannot report single keys (no raw
// mode, TERM=dumb) or the window is too low for the list, numbers and letters are typed instead.
// Every question resolves null when it was broken off: Ctrl-C, Ctrl-D, or the terminal closed.

const KEY = /\x1b\[[0-9;]*[A-Za-z]|\x1bO[A-Z]|[\s\S]/g;
const INTERRUPT = ["\x03", "\x04"];

export function createPrompt({ input = process.stdin, output = process.stdout, env = process.env } = {}) {
  const canRaw = Boolean(input.isTTY && typeof input.setRawMode === "function" && output.isTTY && env.TERM !== "dumb");
  const write = (text) => output.write(text);
  let ended = false;
  input.once("end", () => (ended = true));

  // Gives every piece of input to `onText` until it returns something else than undefined, `until`
  // is settled ("until"), or the input ends (null).
  function listen({ raw, onText, until }) {
    return new Promise((resolve) => {
      const finish = (value) => {
        input.off("data", onData);
        input.off("end", onEnd);
        if (raw) input.setRawMode(false);
        input.pause();
        resolve(value);
      };
      let open = true;
      const end = (value) => {
        if (!open) return;
        open = false;
        finish(value);
      };
      const onData = (chunk) => {
        const value = onText(String(chunk));
        if (value !== undefined) end(value);
      };
      const onEnd = () => end(null);
      if (ended) return void resolve(null);
      if (raw) input.setRawMode(true);
      input.on("data", onData);
      input.on("end", onEnd);
      input.resume();
      const over = () => end("until");
      until?.then(over, over);
    });
  }

  // onKey: what one key answers, or undefined to go on.
  const keys = (onKey, until) =>
    listen({
      raw: true,
      until,
      onText(text) {
        for (const key of text.match(KEY) ?? []) {
          if (INTERRUPT.includes(key)) return null;
          const value = onKey(key);
          if (value !== undefined) return value; // what was typed ahead is dropped: the next question was not seen yet
        }
        return undefined;
      },
    });

  let typed = "";
  async function line(question, until) {
    write(question);
    const take = () => {
      const at = typed.indexOf("\n");
      if (at < 0) return undefined;
      const text = typed.slice(0, at).replace(/\r$/, "");
      typed = typed.slice(at + 1);
      return { text };
    };
    const got = take() ?? (await listen({ raw: false, until, onText: (text) => ((typed += text), take()) }));
    return got?.text ?? got;
  }

  const done = (title, items) => write(`  ${title}: ${items.filter((i) => i.checked).map((i) => i.label).join(", ") || "none"}\n`);
  const ticked = (items) => items.flatMap((item, i) => (item.checked ? [i] : []));

  async function typedList(title, items) {
    for (;;) {
      write(`  ${title}\n`);
      items.forEach((item, i) => write(`   ${String(i + 1).padStart(2)}. [${item.checked ? "x" : " "}] ${item.label}${item.hint ? ` (${item.hint})` : ""}\n`));
      const text = await line("  Numbers to switch on or off, a for all, Enter to go on: ");
      if (text === null) return null;
      const words = text.trim().toLowerCase().split(/[\s,]+/).filter(Boolean);
      if (!words.length) return ticked(items);
      const all = words.includes("a");
      if (all) {
        const on = !items.every((i) => i.checked);
        items.forEach((i) => (i.checked = on));
      } else if (words.every((w) => /^\d+$/.test(w) && items[w - 1])) {
        for (const w of words) items[w - 1].checked = !items[w - 1].checked;
      } else write(`  Please give numbers from 1 to ${items.length}.\n`);
    }
  }

  async function keyList(title, items) {
    let at = 0;
    const cut = (text) => (text.length < (output.columns || 80) ? text : `${text.slice(0, (output.columns || 80) - 2)}…`);
    const lines = () => [
      cut(`  ${title}`),
      ...items.map((item, i) => cut(`  ${i === at ? "›" : " "} [${item.checked ? "x" : " "}] ${item.label}${item.hint ? ` (${item.hint})` : ""}`)),
      cut("  Space: on or off   a: all   Enter: go on   Ctrl-C: stop"),
    ];
    const clear = `\x1b[${items.length + 2}A\x1b[0J`;
    const draw = () => write(`${lines().join("\n")}\n`);
    draw();
    const answer = await keys((key) => {
      if (key === "\r" || key === "\n") return true;
      if (key === " ") items[at].checked = !items[at].checked;
      else if (key === "a" || key === "A") {
        const on = !items.every((i) => i.checked);
        items.forEach((i) => (i.checked = on));
      } else if (/^\x1b[[O]A$/.test(key) || key === "k") at = (at + items.length - 1) % items.length;
      else if (/^\x1b[[O]B$/.test(key) || key === "j") at = (at + 1) % items.length;
      else return undefined;
      write(clear);
      draw();
      return undefined;
    });
    if (answer === null) return null;
    write(clear);
    return ticked(items);
  }

  async function typedChoice(title, items) {
    for (;;) {
      write(`  ${title}\n`);
      items.forEach((item, i) => write(`   ${String(i + 1).padStart(2)}. ${item.label}${item.hint ? ` (${item.hint})` : ""}\n`));
      const text = await line("  A number, or Enter for 1: ");
      if (text === null) return null;
      const n = text.trim() === "" ? 1 : /^\d+$/.test(text.trim()) ? Number(text) : 0;
      if (items[n - 1]) return n - 1;
      write(`  Please give a number from 1 to ${items.length}.\n`);
    }
  }

  async function keyChoice(title, items) {
    let at = 0;
    const cut = (text) => (text.length < (output.columns || 80) ? text : `${text.slice(0, (output.columns || 80) - 2)}…`);
    const draw = () => write(`${[cut(`  ${title}`), ...items.map((item, i) => cut(`  ${i === at ? "›" : " "} ${item.label}${item.hint ? ` (${item.hint})` : ""}`)), cut("  Arrows: choose   Enter: go on   Ctrl-C: stop")].join("\n")}\n`);
    const clear = `\x1b[${items.length + 2}A\x1b[0J`;
    draw();
    const answer = await keys((key) => {
      if (key === "\r" || key === "\n") return true;
      if (/^\x1b[[O]A$/.test(key) || key === "k") at = (at + items.length - 1) % items.length;
      else if (/^\x1b[[O]B$/.test(key) || key === "j") at = (at + 1) % items.length;
      else return undefined;
      write(clear);
      draw();
      return undefined;
    });
    if (answer === null) return null;
    write(clear);
    return at;
  }

  return {
    /** One of several, the first is suggested. items: [{ label, hint? }]. Resolves its place. */
    async select(title, items) {
      const byKey = canRaw && (output.rows || 24) > items.length + 3;
      const answer = await (byKey ? keyChoice(title, items) : typedChoice(title, items));
      if (answer !== null) write(`  ${title} ${items[answer].label}\n`);
      return answer;
    },

    /** items: [{ label, hint?, checked? }]. Resolves the places of the ticked ones. */
    async checkbox(title, given) {
      const items = given.map((i) => ({ ...i, checked: i.checked === true }));
      const byKey = canRaw && (output.rows || 24) > items.length + 3;
      const answer = await (byKey ? keyList(title, items) : typedList(title, items));
      if (answer) done(title, items);
      return answer;
    },

    async confirm(question, byDefault = true) {
      const text = `  ${question} ${byDefault ? "[Y/n]" : "[y/N]"} `;
      if (!canRaw) {
        const answer = await line(text);
        return answer === null ? null : answer.trim() === "" ? byDefault : /^(y|yes)$/i.test(answer.trim());
      }
      write(text);
      const answer = await keys((key) => (/^[\r\n]$/.test(key) ? byDefault : /^y$/i.test(key) ? true : /^n$/i.test(key) ? false : undefined));
      write(answer === null ? "\n" : `${answer ? "yes" : "no"}\n`);
      return answer;
    },

    /** "done" (Enter), "skip" (s), or "until" when the promise is settled first. */
    async wait(question, until) {
      if (!canRaw) {
        const answer = await line(`  ${question} `, until);
        if (answer === null) return null;
        if (answer === "until") write("\n");
        return answer === "until" ? "until" : /^s(kip)?$/i.test(answer.trim()) ? "skip" : "done";
      }
      write(`  ${question} `);
      const answer = await keys((key) => (/^[\r\n]$/.test(key) ? "done" : /^s$/i.test(key) ? "skip" : undefined), until);
      write("\n");
      return answer;
    },
  };
}
