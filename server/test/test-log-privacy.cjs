// Values typed into pages never reach a file or stderr, through the real server:
// failed and successful calls, a batch, use_tool, a run_code script, and
// every file AutoDOM writes under AUTODOM_HOME.
//
// Usage:  node server/test/test-log-privacy.cjs
const fs = require("fs");
const path = require("path");
const { startBridge, checker, sleep } = require("./bridge-harness.cjs");

const { check, done } = checker();
const secret = (n) => `S3cret-${n}-Zq9`;

function filesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? filesUnder(p) : [p];
  });
}

(async () => {
  const h = await startBridge({ port: 19868, env: { AUTODOM_AUDIT: "all", AUTODOM_DEBUG: "1", AUTODOM_WIRE_LOG: "1" } });
  try {
    // The page repeats what was typed in its error, as real pages do.
    h.reply = (m) =>
      m.tool === "set_storage" ? { success: true } : { error: `Could not use ${JSON.stringify(m.params)}` };

    await h.call("type_text", { selector: "#password", text: secret(1) });
    await h.call("fill_form", { fields: [{ selector: "#card", value: secret(2) }] });
    await h.call("use_tool", { name: "set_cookie", args: { name: "session", value: secret(3) } });
    await h.call("use_tool", { name: "set_storage", args: { key: "auth", value: secret(4) } });
    await h.call("use_tool", { name: "batch_actions", args: { actions: [{ tool: "type_text", args: { selector: "#pw", text: secret(5) } }] } });
    await h.call("navigate", { url: `https://x.test/cb?access_token=${secret(6)}` });
    const run = await h.call("run_code", {
      code: `try { await autodom.type_text({ selector: "#pw", text: input.v }); } catch (e) {} return 1;`,
      input: { v: "typed-by-script", password: secret(7) },
    });
    check("the script ran", run?.result === 1 || run?.ok === true, run);
    const diag = JSON.stringify(await h.call("use_tool", { name: "autodom_diagnostics", args: {} }));
    await sleep(400);

    const home = path.join(h.root, "home");
    const files = filesUnder(home);
    const names = files.map((f) => path.relative(home, f));
    check("the audit log and the tool error log were written", names.some((n) => n.startsWith("audit")) && names.includes(path.join("logs", "tool-errors.log")), names);
    for (let n = 1; n <= 7; n++) {
      // The wire log is a full record that the user switched on.
      const where = files.filter((f) => path.basename(f) !== "wire.log" && fs.readFileSync(f, "utf8").includes(secret(n))).map((f) => path.relative(home, f));
      check(`value ${n} is in no file`, where.length === 0, where);
      check(`value ${n} is not in stderr or diagnostics`, !h.err.includes(secret(n)) && !diag.includes(secret(n)));
    }
    const calls = files.filter((f) => /runs/.test(f)).map((f) => fs.readFileSync(f, "utf8")).join("");
    check("a run record masks what its calls typed", /"tool":"type_text"[^}]*"text":"\[REDACTED\]"/.test(calls), calls);
    const audit = files.filter((f) => /audit/.test(f)).map((f) => fs.readFileSync(f, "utf8")).join("");
    check("the audit log still says which field and which site", /#password/.test(audit) && /x\.test/.test(audit));
    if (process.platform !== "win32") {
      const open = files.filter((f) => /audit|logs|runs/.test(path.relative(home, f)) && fs.statSync(f).mode & 0o077);
      check("log files are private to the user", open.length === 0, open);
      check("the wire log is one of them, not in the shared temp folder", names.includes(path.join("logs", "wire.log")), names);
    }
  } finally {
    await h.stop();
  }
  done();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
