// Questions in the maintainer's terminal. A passphrase is not shown, and without a terminal the answers
// are read from stdin, one per line.
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

async function ask(questions, { hidden }) {
  const tty = process.stdin.isTTY;
  let quiet = false;
  const output = new Writable({ write: (chunk, _enc, done) => (quiet || process.stderr.write(chunk), done()) });
  const rl = createInterface({ input: process.stdin, output, terminal: tty });
  const lines = rl[Symbol.asyncIterator]();
  const answers = [];
  for (const question of questions) {
    if (tty) {
      // As the prompt of readline, which draws the whole line again after a correction.
      rl.setPrompt(question);
      rl.prompt();
    }
    quiet = hidden;
    const { value = "" } = await lines.next();
    quiet = false;
    if (tty && hidden) process.stderr.write("\n");
    answers.push(value);
  }
  rl.close();
  return answers;
}

export const askPassphrase = (questions) => ask(questions, { hidden: true });
export const askAll = (questions) => ask(questions, { hidden: false });
