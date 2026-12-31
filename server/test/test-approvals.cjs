// A held call runs only on the user's yes, through the real server: owning the port
// itself, and as workers behind a broker (the default).
//
//   1. confirm_action alone never runs it: it waits, and says who has to answer.
//   2. The user's yes runs it once with the held parameters; no, or no answer, does not.
//   3. A yes that comes after confirm_action gave up waiting counts for the next one.
//   4. An answer from anything but a linked browser is ignored.
//   5. Behind a broker each session gets its own request and its own answer.
//   6. A browser that cannot ask, or none at all: refused, with the reason.
//   7. A client that can prompt (elicitation) asks inline and the browser stays quiet.
//   8. The answer counts for the page the question named: that page goes with the approved
//      call, and when the browser says the page changed, the user is asked anew.
//
// Usage:  node server/test/test-approvals.cjs
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");
const { startBridge, makeRoot, checker, sleep, META } = require("./bridge-harness.cjs");

const { check, done } = checker();
const env = { AUTODOM_CONFIRM_MODE: "true", AUTODOM_CONFIRM_WAIT_MS: "400", AUTODOM_AUDIT: "0" };
const URL_A = "https://a.test/?token=s3cr3t";
const until = async (fn) => {
  for (let i = 0; i < 80 && !fn(); i++) await sleep(25);
  return fn();
};

async function owner() {
  const h = await startBridge({ port: 19861, env });
  try {
    const held = await h.call("navigate", { url: URL_A });
    check("the call is held", held.confirmRequired === true && h.frames.length === 0, held);
    const asked = await until(() => h.approvals[0]);
    check(
      "the browser is asked, with what will run",
      asked && asked.confirmId === held.confirmId && asked.tool === "navigate" && asked.domain === "a.test" && asked.client === "harness" && /a\.test/.test(asked.params) && asked.expiresAt > Date.now(),
      asked,
    );

    const alone = await h.call("confirm_action", { confirmId: held.confirmId });
    check("confirm_action without an answer does not run it", alone.waitingForUser === true && /side panel/i.test(alone.message) && h.frames.length === 0, alone);

    // A page on this machine, or a worker with the lock file's token, is not the user.
    const lock = JSON.parse(fs.readFileSync(path.join(h.root, "tmp", "autodom-bridge-19861.json"), "utf8"));
    const other = new WebSocket("ws://127.0.0.1:19861", { headers: { "x-autodom-token": lock.token, Authorization: `Bearer ${lock.token}` } });
    await new Promise((r) => (other.once("open", r), other.once("error", r)));
    if (other.readyState === 1) {
      other.send(JSON.stringify({ type: "PROXY_HELLO", clientId: "x", pid: process.pid }));
      other.send(JSON.stringify({ type: "APPROVAL_DECISION", clientId: asked.clientId, confirmId: held.confirmId, approved: true }));
    }
    check("the second connection was a worker's", other.readyState === 1, other.readyState);
    await sleep(100);
    const still = await h.call("confirm_action", { confirmId: held.confirmId });
    check("a worker's answer is ignored", still.waitingForUser === true && h.frames.length === 0, still);
    other.terminate();

    h.decide(asked, true); // after confirm_action stopped waiting
    await sleep(100);
    const ran = await h.call("confirm_action", { confirmId: held.confirmId });
    check("the user's yes runs it, with the held parameters", ran.confirmed === true && h.frames.length === 1 && h.frames[0].params.url === URL_A && h.frames[0].confirmed === true, ran);
    const twice = await h.call("confirm_action", { confirmId: held.confirmId });
    check("it runs once", /No pending confirmation/.test(twice.error || "") && h.frames.length === 1, twice);

    // Waiting while the user answers.
    const second = await h.call("navigate", { url: "https://b.test/" });
    const waiting = h.call("confirm_action", { confirmId: second.confirmId });
    await until(() => h.approvals.find((a) => a.confirmId === second.confirmId));
    h.decide(h.approvals.find((a) => a.confirmId === second.confirmId), false);
    const no = await waiting;
    check("the user's no does not run it", no.cancelled === true && /rejected/i.test(no.message) && h.frames.length === 1, no);

    const third = await h.call("navigate", { url: "https://c.test/" });
    await h.call("cancel_action", { confirmId: third.confirmId });
    check("a dropped request leaves the browser", await until(() => h.withdrawn.some((d) => d.confirmId === third.confirmId)), h.withdrawn);

    // A paused script: no means ApprovalDenied inside it.
    const code = 'try { return (await autodom.navigate({ url: "https://d.test/" })) } catch (e) { return e.name }';
    for (const [answer, want] of [[true, "ran"], [false, "ApprovalDenied"]]) {
      const before = h.frames.length;
      const paused = await h.call("run_code", { code });
      const req = await until(() => h.approvals.find((a) => a.confirmId === paused.confirmId));
      h.decide(req, answer);
      const out = await h.call("confirm_action", { confirmId: paused.confirmId });
      const ok = answer ? h.frames.length === before + 1 : out.result === want && h.frames.length === before;
      check(`a paused script, answered ${answer ? "yes" : "no"}`, paused.suspended === true && ok, out);
    }
  } finally {
    await h.stop();
  }
}

async function brokered() {
  const PORT = 19862;
  const root = makeRoot();
  const common = { ...env, AUTODOM_BROKER: "1", AUTODOM_BROKER_ORPHAN_EXIT_MS: "1500" };
  const a = await startBridge({ port: PORT, root, env: common });
  const b = await startBridge({ port: PORT, root, link: false, env: common });
  try {
    const heldA = await a.call("navigate", { url: "https://a.test/" });
    const heldB = await b.call("navigate", { url: "https://b.test/" });
    const reqA = await until(() => a.approvals.find((r) => r.confirmId === heldA.confirmId));
    const reqB = await until(() => a.approvals.find((r) => r.confirmId === heldB.confirmId));
    check("broker: both sessions ask in the one browser", reqA && reqB && reqA.clientId !== reqB.clientId, { reqA, reqB });
    a.decide({ clientId: reqA.clientId, confirmId: reqB.confirmId }, true); // the wrong session's id
    a.decide(reqB, true);
    await sleep(150);
    const runB = await b.call("confirm_action", { confirmId: heldB.confirmId });
    check("broker: B's yes runs B's call", runB.confirmed === true && a.frames.length === 1 && a.frames[0].params.url === "https://b.test/", runB);
    const runA = await a.call("confirm_action", { confirmId: heldA.confirmId });
    check("broker: A still waits for its own answer", runA.waitingForUser === true && a.frames.length === 1, runA);
  } finally {
    await b.stop({ keepRoot: true });
    await a.stop();
  }
}

const ONE = { site: "one.test", tabId: 7 };
const TWO = { site: "two.test", tabId: 7 };
// The browser as it answers an approved call: only when the yes was for the page it shows.
const pageKeeper = (h) => (m) => {
  if (m.confirmed && m.approvedFor?.site === h.page.site && m.approvedFor?.tabId === h.page.tabId) return { success: true, ranOn: h.page.site };
  return { approvalRequired: true, ...(m.confirmed && { pageChanged: true }), tool: m.tool, tier: "destructive", domain: h.page.site, shown: h.page, message: `asks for ${h.page.site}` };
};

async function followsPage(who, asker, h) {
  h.page = ONE;
  h.reply = pageKeeper(h);
  const mark = h.frames.length;
  const held = await asker.call("set_storage", { key: "k", value: "v" });
  const req = await until(() => h.approvals.find((r) => r.confirmId === held.confirmId));
  check(`${who}: the question names the page`, held.domain === "one.test" && req?.domain === "one.test", { held, req });
  h.page = TWO; // the tab moves on while the user thinks
  h.decide(req, true);
  await sleep(100);
  const again = await asker.call("confirm_action", { confirmId: held.confirmId });
  const sent = h.frames.slice(mark);
  check(`${who}: the call says what the yes was for`, sent.length === 1 && sent[0].confirmed === true && sent[0].asked === true && JSON.stringify(sent[0].approvedFor) === JSON.stringify(ONE), sent);
  check(`${who}: for another page it is held again`, again.confirmRequired === true && again.confirmId !== held.confirmId && again.domain === "two.test" && again.tool === "set_storage", again);
  const alone = await asker.call("confirm_action", { confirmId: again.confirmId });
  check(`${who}: and waits for a new answer`, alone.waitingForUser === true && h.frames.length === mark + 1, alone);
  h.decide(await until(() => h.approvals.find((r) => r.confirmId === again.confirmId)), true);
  await sleep(100);
  const ran = await asker.call("confirm_action", { confirmId: again.confirmId });
  check(`${who}: which runs it there, once`, ran.confirmed === true && ran.result?.ranOn === "two.test" && h.frames.length === mark + 2, ran);
}

async function pages() {
  const h = await startBridge({ port: 19873, env });
  try {
    await followsPage("owner", h, h);

    // A tool whose answer is text.
    h.page = ONE;
    const code = await h.call("execute_code", { code: "return 1" });
    h.page = TWO;
    h.decide(await until(() => h.approvals.find((r) => r.confirmId === code.confirmId)), true);
    await sleep(100);
    const codeAgain = await h.call("confirm_action", { confirmId: code.confirmId });
    check("execute_code is held again too", codeAgain.confirmRequired === true && codeAgain.confirmId !== code.confirmId, codeAgain);
    await h.call("cancel_action", { confirmId: codeAgain.confirmId });

    // A script that waits at such a call is asked again as well, and then goes on.
    h.page = ONE;
    const paused = await h.call("run_code", { code: 'const r = await autodom.set_storage({ key: "k", value: "v" }); return { ranOn: r.ranOn, after: 1 };' });
    h.page = TWO;
    h.decide(await until(() => h.approvals.find((r) => r.confirmId === paused.confirmId)), true);
    await sleep(100);
    const second = await h.call("confirm_action", { confirmId: paused.confirmId });
    check("a script: held again on the new page", second.confirmRequired === true && second.confirmId !== paused.confirmId, second);
    h.decide(await until(() => h.approvals.find((r) => r.confirmId === second.confirmId)), true);
    await sleep(100);
    const end = await h.call("confirm_action", { confirmId: second.confirmId });
    check("a script: goes on after the new answer", /two\.test/.test(JSON.stringify(end)) && !end.confirmRequired, end);

    // The browser asked (a rule, or a call that always asks), not the server.
    h.page = ONE;
    const byBrowser = await h.call("type_text", { selector: "#a", text: "x" });
    check("the browser's own question keeps its page too", byBrowser.confirmRequired === true && byBrowser.domain === "one.test", byBrowser);
    h.decide(await until(() => h.approvals.find((r) => r.confirmId === byBrowser.confirmId)), true);
    await sleep(100);
    const typed = await h.call("confirm_action", { confirmId: byBrowser.confirmId });
    check("and runs on it", typed.result?.ranOn === "one.test" && h.frames.at(-1).asked === true, typed);
  } finally {
    await h.stop();
  }

  const root = makeRoot();
  const port = 19874;
  const broker = { ...env, AUTODOM_BROKER: "1" };
  const a = await startBridge({ port, root, env: broker });
  const b = await startBridge({ port, root, env: broker, link: false });
  try {
    await followsPage("worker", b, a);
  } finally {
    await b.stop({ keepRoot: true });
    await a.stop();
  }
}

async function cannotAsk() {
  const old = await startBridge({ port: 19863, env, features: ["domains"] });
  try {
    const held = await old.call("navigate", { url: "https://a.test/" });
    const r = await old.call("confirm_action", { confirmId: held.confirmId });
    check("an extension that cannot ask: refused, and says to update", /update/i.test(r.error || "") && old.frames.length === 0, r);
  } finally {
    await old.stop();
  }
  const none = await startBridge({ port: 19864, env: { ...env, AUTODOM_SCRIPT_SAVE: "ask" }, link: false });
  try {
    const held = await none.call("script_save", { name: "x", code: "return 1" });
    const r = await none.call("confirm_action", { confirmId: held.confirmId });
    check("no browser: refused, and says so", /no browser/i.test(r.error || "") && !fs.existsSync(path.join(none.root, "home", "scripts")), r);
  } finally {
    await none.stop();
  }
}

async function inline() {
  const meta = { ...META, "io.modelcontextprotocol/clientCapabilities": { elicitation: {} } };
  const h = await startBridge({ port: 19865, env, meta });
  try {
    const r = await h.call("navigate", { url: "https://a.test/" });
    check("a client that can prompt is asked inline", /inputRequests|input_required|Allow it/i.test(JSON.stringify(r)), r);
    await sleep(150);
    check("and the browser is not asked as well", h.approvals.length === 0 && h.frames.length === 0, h.approvals);
    h.page = { site: "one.test", tabId: 7 };
    const here = await h.call("set_storage", { key: "k", value: "v" });
    check("the inline question names the page as well", /on one\.test/.test(JSON.stringify(here)), here);
  } finally {
    await h.stop();
  }
}

Promise.all([owner(), brokered(), pages(), cannotAsk(), inline()]).then(done, (err) => {
  console.error(err);
  process.exit(1);
});
