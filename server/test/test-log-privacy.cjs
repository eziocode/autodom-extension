// Values typed into pages never reach a file or stderr, through the real server:
// failed and successful calls, a batch, use_tool, a run_code script, and
// every file AutoDOM writes under AUTODOM_HOME. Nor does a chat reach stderr, which a background
// server keeps in a file: not the question, the answer, the page, a key, or an error that quotes them.
//
// Usage:  node server/test/test-log-privacy.cjs
const fs = require("fs");
const http = require("http");
const path = require("path");
const WebSocket = require("ws");
const { startBridge, checker, sleep } = require("./bridge-harness.cjs");

const { check, done } = checker();
const secret = (n) => `S3cret-${n}-Zq9`;

function filesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? filesUnder(p) : [p];
  });
}

// Every way a chat can go, each with marks of its own, and messages that cannot be read.
async function chats() {
  const PORT = 19868;
  const mark = (name) => `MARK-${name}-7c1e`;
  // A provider that repeats the question, in its answer or in its error, as real ones do.
  const provider = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const asked = JSON.parse(body || "{}");
      if (asked.stream && req.url.startsWith("/broken")) return res.writeHead(400).end(`cannot stream: ${JSON.stringify(asked.messages.at(-1))}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: `${mark("answer")} to ${body.length}` } }] }));
    });
  });
  await new Promise((r) => provider.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${provider.address().port}`;
  const h = await startBridge({ port: PORT, env: { AUTODOM_DEBUG: "1" } });
  try {
    const answers = new Map();
    h.ws.on("message", (data) => {
      const m = JSON.parse(data);
      if (m.type === "AI_CHAT_RESPONSE") answers.set(m.id, m);
    });
    // A normal window, as the real extension says: of others the files get no details anyway.
    h.reply = (m) => ({ error: `${mark("toolresult")} for ${m.tool}`, __private: false });
    const chat = async (id, text, name, config = {}) => {
      h.ws.send(JSON.stringify({ type: "AI_CHAT_REQUEST", id, text, provider: name, providerConfig: { provider: config.provider ?? name, ...config }, context: { title: mark("title"), url: `https://${mark("address")}.test/` } }));
      for (let i = 0; i < 200 && !answers.has(id); i++) await sleep(25);
      return answers.get(id);
    };
    const key = { openaiApiKey: mark("configkey"), openaiModel: "m" };
    const ok = await chat("p1", `Explain ${mark("direct")}`, "openai", { ...key, openaiBaseUrl: `${base}/ok/v1` });
    check("a provider answered", ok?.response?.includes(mark("answer")), ok);
    const again = await chat("p2", `Explain ${mark("fallback")}`, "openai", { ...key, openaiBaseUrl: `${base}/broken/v1` });
    check("and so did one that cannot stream", again?.response?.includes(mark("answer")), again);
    await chat("p3", `Explain ${mark("object")}`, { provider: "openai", apiKey: mark("keyinobject") }, { ...key, provider: "openai", openaiBaseUrl: `${base}/ok/v1`, ollamaBaseUrl: `http://me:${mark("ollama")}@127.0.0.1:1` });
    await chat("p4", `${mark("cli")} please`, "cli", { cliBinary: "/nowhere/claude", cliKind: "claude" });
    const queued = await chat("q1", `Why ${mark("queued")}?`, "ide");
    const number = /#(\d+)/.exec(queued?.response || "")?.[1];
    check("a question waits for the IDE's agent", !!number, queued);
    await h.call("respond_to_chat", { requestId: Number(number), response: mark("agentanswer") });
    await chat("q2", `summarize ${mark("rich")}`, "ide");
    await chat("q5", `${mark("lookup")}: what does this page say?`, "ide");
    await chat("q3", `go to the shop, fill in ${mark("automation")} and then submit the form`, "ide");
    await chat("q4", `click ${mark("click")}`, "ide");

    // Messages that cannot be read: the error of JSON.parse quotes them.
    h.ws.send(`${mark("frame")} is no JSON`);
    h.proc.stdin.write(`${mark("stdin")} is no JSON\n`);
    // A website that tries the port.
    const site = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: `https://${mark("website").toLowerCase()}.test` });
    await new Promise((r) => site.on("error", r).on("close", r));
    await sleep(300);

    const names = ["answer", "toolresult", "title", "address", "configkey", "direct", "fallback", "object", "keyinobject", "ollama", "cli", "queued", "agentanswer", "rich", "lookup", "automation", "click", "frame", "stdin", "website"];
    for (const name of names) {
      // JSON.parse quotes no more than ten characters or so.
      const at = h.err.toLowerCase().indexOf(mark(name).slice(0, 8).toLowerCase());
      check(`${name} is not in stderr`, at < 0, h.err.slice(Math.max(0, at - 60), at + 80));
    }
    // The files: AutoDOM's own look at the page carries words of the question in its script. Only its
    // first 300 characters are logged, so the mark has to be the first word.
    const files = filesUnder(path.join(h.root, "home")).filter((f) => path.basename(f) !== "wire.log").map((f) => fs.readFileSync(f, "utf8").toLowerCase()).join("");
    check("the look at the page is in the audit log", /"tool":"execute_code"/.test(files) && files.includes("query_hints"));
    for (const name of ["answer", "direct", "fallback", "object", "cli", "queued", "rich", "lookup", "agentanswer"]) {
      const at = files.indexOf(mark(name).toLowerCase());
      check(`${name} is in no file`, at < 0, files.slice(Math.max(0, at - 90), at + 60));
    }
    check("its size is", /Chat request: \d+ characters/.test(h.err) && /responded: \d+ characters/.test(h.err));
    check("what went wrong is still said", /streaming failed \(Error, HTTP 400\)/.test(h.err) && /SyntaxError/.test(h.err) && /Rejected WS connection \(origin=a website/.test(h.err));
  } finally {
    await h.stop();
    provider.close();
  }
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
  await chats();
  done();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
