// Uploads through the real server: only checked files reach the browser, by their real
// path, and what the user approved is what is sent.
//
// Usage:  node server/test/test-uploads.cjs
const fs = require("fs");
const path = require("path");
const { startBridge, makeRoot, checker, sleep } = require("./bridge-harness.cjs");

const { check, done } = checker();

async function main() {
  const root = makeRoot();
  const up = path.join(root, "up");
  const secret = path.join(root, "secret");
  fs.mkdirSync(up);
  fs.mkdirSync(secret);
  fs.writeFileSync(path.join(up, "cv.pdf"), "cv");
  fs.writeFileSync(path.join(up, ".env"), "KEY=1");
  fs.writeFileSync(path.join(secret, "notes.txt"), "private");
  fs.symlinkSync(path.join(secret, "notes.txt"), path.join(up, "photo.png"));
  fs.symlinkSync(path.join(up, "cv.pdf"), path.join(up, "latest.pdf"));
  // The test's own temp folder would be allowed: point the server's elsewhere.
  const h = await startBridge({ port: 19871, root, env: { AUTODOM_FILE_DIRS: up, AUTODOM_CONFIRM_WAIT_MS: "300" } });
  // The extension asks for every upload that is not confirmed.
  h.reply = (m) => (m.tool === "upload_file" && !m.confirmed ? { approvalRequired: true, tool: m.tool, tier: "destructive", domain: "a.test", message: `This gives a.test a file: ${m.params.files}` } : { success: true });
  const upload = (args) => h.call("use_tool", { name: "upload_file", args: { selector: "#f", ...args } });
  try {
    for (const [name, args, why] of [
      ["outside the folders", { files: [path.join(secret, "notes.txt")] }, /outside the folders/],
      ["a link that leads outside", { files: [path.join(up, "photo.png")] }, /outside the folders/],
      ["dot-dot", { filePath: `${up}/../secret/notes.txt` }, /outside the folders/],
      ["a hidden file", { files: [path.join(up, ".env")] }, /hidden/],
      ["one bad file among good ones", { files: [path.join(up, "cv.pdf"), path.join(up, ".env")] }, /hidden/],
    ]) {
      const r = await upload(args);
      check(`${name}: refused before the browser`, r.blocked === true && why.test(r.error) && h.frames.length === 0, r);
    }
    const batch = await h.call("batch_actions", { actions: [{ tool: "upload_file", params: { selector: "#f", files: [path.join(secret, "notes.txt")] } }] });
    check("inside a batch as well", /outside the folders/.test(JSON.stringify(batch)) && h.frames.length === 0, batch);
    const script = await h.call("run_code", { code: `try { return await autodom.upload_file({ selector: "#f", files: [${JSON.stringify(path.join(secret, "notes.txt"))}] }) } catch (e) { return e.message }` });
    check("and from a script", /outside the folders/.test(JSON.stringify(script)) && h.frames.length === 0, script);

    const held = await upload({ files: [path.join(up, "latest.pdf")] });
    const asked = h.approvals.at(-1);
    check("a good file is held, by its real path", held.confirmRequired === true && h.frames[0].params.files[0] === path.join(up, "cv.pdf"), held);
    check("the user sees that path", asked && asked.reason.includes(path.join(up, "cv.pdf")), asked);
    // The link moves between the question and the answer.
    fs.unlinkSync(path.join(up, "latest.pdf"));
    fs.symlinkSync(path.join(secret, "notes.txt"), path.join(up, "latest.pdf"));
    h.decide(asked, true);
    await sleep(100);
    const ran = await h.call("confirm_action", { confirmId: held.confirmId });
    const sent = h.frames.at(-1);
    check("the approved file is sent, not what the link says now", ran.confirmed === true && sent.confirmed === true && same(sent.params.files, [path.join(up, "cv.pdf")]), sent);

    const again = await upload({ files: [path.join(up, "cv.pdf")] });
    fs.unlinkSync(path.join(up, "cv.pdf"));
    fs.symlinkSync(path.join(secret, "notes.txt"), path.join(up, "cv.pdf"));
    const n = h.frames.length;
    h.decide(h.approvals.at(-1), true);
    await sleep(100);
    const swapped = await h.call("confirm_action", { confirmId: again.confirmId });
    check("a file swapped for a link after the approval is not sent", /outside the folders|changed after/.test(JSON.stringify(swapped)) && h.frames.length === n, swapped);
  } finally {
    await h.stop();
  }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

main().then(done, (err) => {
  console.error(err);
  process.exit(1);
});
