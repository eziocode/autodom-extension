// Who may link to the server's WebSocket port, through the real server:
//
//   1. The extension links with the proof that its helper makes, and gets the server's.
//   2. An Origin alone, a wrong, repeated, late or missing proof: no link, no tool call.
//   3. A Host that is not this machine, a token in the URL, a wrong token: refused.
//   4. An older extension is told to reload once, then refused.
//   5. The token ends: a new one after its life time, and at once with BRIDGE_REVOKE. The files
//      follow, AutoDOM's own parts link again, the old token is dead.
//
// Usage:  node server/test/test-link-proof.cjs
const { startBridge, makeRoot, checker, sleep } = require("./bridge-harness.cjs");
const { ORIGIN, linkBrowser, linkProgram, secretOf } = require("../../tests/helpers/link.cjs");
const fs = require("fs");
const http = require("http");
const path = require("path");
const WebSocket = require("ws");

const { check, done } = checker();
const refused = (p) => p.then((ws) => (ws.terminate(), "linked"), (err) => err.code || err.status || err.message);
// Everything a raw socket hears until it closes, or until `ms` have passed.
const hear = (port, { origin = ORIGIN, send = [], ms = 1500 } = {}) =>
  new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, origin ? { origin } : {});
    const heard = [];
    const end = (code) => (clearTimeout(timer), ws.terminate(), resolve({ heard, code }));
    const timer = setTimeout(() => end("open"), ms);
    ws.on("open", () => send.forEach((m) => ws.send(typeof m === "string" ? m : JSON.stringify(m))));
    ws.on("message", (d) => heard.push(JSON.parse(String(d))));
    ws.on("unexpected-response", (_q, res) => end(res.statusCode));
    ws.on("error", () => {});
    ws.on("close", (code) => end(code));
  });
// Only the status of a WebSocket request, with headers of our choice.
const upgrade = (port, headers, url = "/") =>
  new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path: url, headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers } });
    req.on("upgrade", (_res, socket) => (socket.destroy(), resolve(101)));
    req.on("response", (res) => (res.resume(), resolve(res.statusCode)));
    req.on("error", () => resolve("error"));
    req.end();
  });
const KEEPALIVE = { type: "KEEPALIVE", instanceId: "inst_old", browser: { name: "Old", hasWindow: true } };

async function link() {
  const PORT = 19881;
  const h = await startBridge({ port: PORT, env: { AUTODOM_LINK_PROOF_MS: "700" }, link: false });
  try {
    const { token } = await secretOf(PORT);

    const alone = await hear(PORT, { ms: 2500 });
    check("an Origin alone hears the challenge and nothing else, then is closed", alone.heard.length === 1 && alone.heard[0].type === "LINK_CHALLENGE" && alone.code === 1008, alone);
    const page = await hear(PORT, { origin: "https://a.test" });
    check("a web page gets no challenge", page.code === 401 && page.heard.length === 0, page);
    const other = await hear(PORT, { origin: "chrome-extension://" + "a".repeat(32) });
    check("another extension gets no challenge", other.code === 401, other);
    const nobody = await hear(PORT, { origin: null });
    check("a program without a token gets no challenge", nobody.code === 401, nobody);

    let used;
    const good = await linkBrowser(PORT, { answer: (_c, right) => (used = right) });
    check("the right proof links, and the server proves itself too", good.readyState === 1);
    const info = new Promise((r) => good.on("message", (d) => JSON.parse(String(d)).type === "SERVER_INFO" && r(true)));
    good.send(JSON.stringify({ ...KEEPALIVE, instanceId: "inst_good", features: ["domains", "approvals"] }));
    check("then the browser is served", (await Promise.race([info, sleep(2000)])) === true);

    for (const [why, answer] of [
      ["a wrong proof", (_c, right) => ({ ...right, proof: "0".repeat(64) })],
      ["another link's proof", () => used],
      ["no proof in the answer", (_c, right) => ({ ...right, proof: undefined })],
      ["no challenge for the server", (_c, right) => ({ ...right, challenge: undefined })],
      ["text that is no JSON", () => "hello"],
      ["a tool result instead", () => ({ type: "TOOL_RESULT", id: 1, result: {} })],
      ["the token itself", (_c, right) => ({ ...right, proof: token })],
    ]) {
      const code = await refused(linkBrowser(PORT, { answer }));
      check(`${why}: closed`, code === 1008, code);
    }
    const big = await refused(linkBrowser(PORT, { answer: () => "x".repeat(5000) }));
    check("a large first message: dropped", big === 1008 || big === 1006, big);
    check("the browser that is linked stays linked", good.readyState === 1);

    const crowd = await Promise.all(Array.from({ length: 12 }, () => hear(PORT, { ms: 2500 })));
    const turned = crowd.filter((c) => c.code === 401).length;
    check("only a few may wait for a proof at a time", turned === 4, crowd.map((c) => c.code));
    const after = await linkBrowser(PORT);
    check("and the next one gets in", after.readyState === 1);
    after.terminate();

    const bearer = { Authorization: `Bearer ${token}` };
    check("a program links with the token in the header", (await upgrade(PORT, bearer)) === 101);
    check("a wrong token: refused", (await upgrade(PORT, { Authorization: "Bearer nope" })) === 401);
    check("a token in the URL: refused", (await upgrade(PORT, {}, `/?token=${token}`)) === 401);
    check("a foreign Host: refused, with the token too", (await upgrade(PORT, { ...bearer, Host: `evil.test:${PORT}` })) === 403);
    check("a foreign Host: no challenge", (await upgrade(PORT, { Origin: ORIGIN, Host: `evil.test:${PORT}` })) === 403);
    check("localhost is fine", (await upgrade(PORT, { ...bearer, Host: `localhost:${PORT}` })) === 101);

    check("no secret in the server's output", !h.err.includes(token) && !h.err.includes(used.proof) && !h.err.includes(used.challenge));
    good.terminate();
  } finally {
    await h.stop();
  }
}

async function olderExtension() {
  const PORT = 19882;
  const h = await startBridge({ port: PORT, link: false });
  try {
    await secretOf(PORT);
    const types = (r) => r.heard.map((m) => m.type).join();
    const first = await hear(PORT, { send: [KEEPALIVE] });
    const reload = first.heard.find((m) => m.type === "SELF_UPDATE_RESULT");
    check("an older extension is told to reload", reload?.ok === true && reload.extensionUpdated === true && first.code === 1008, first);
    check("and gets nothing else", types(first) === "LINK_CHALLENGE,SELF_UPDATE_RESULT", types(first));
    const second = await hear(PORT, { send: [KEEPALIVE] });
    check("still old after that: refused, not reloaded again", types(second) === "LINK_CHALLENGE,PORT_BUSY_OTHER_BROWSER" && second.code === 1008, second);
    const another = await hear(PORT, { send: [{ ...KEEPALIVE, instanceId: "inst_two" }] });
    check("another browser gets its own chance", types(another).includes("SELF_UPDATE_RESULT"), another);
    // The list of those told has an end. Then nobody is told, or each try would mean another reload.
    for (let i = 0; i < 100; i++) await hear(PORT, { send: [{ ...KEEPALIVE, instanceId: `inst_${i}` }] });
    const late = [1, 2].map(() => ({ ...KEEPALIVE, instanceId: "inst_late" }));
    for (const send of late) {
      const heard = await hear(PORT, { send: [send] });
      check("with the list full, a new one is refused and never told to reload", types(heard) === "LINK_CHALLENGE,PORT_BUSY_OTHER_BROWSER", types(heard));
    }
    const r = await h.call("list_tabs");
    check("no call reaches a refused browser", /No browser|not connected|extension/i.test(JSON.stringify(r)), r);
  } finally {
    await h.stop();
  }
}

// A server that owns the port, a second one behind it as an IDE would start it, and a browser.
async function tokenEnds() {
  const PORT = 19883;
  const LIFE = 3500;
  const root = makeRoot();
  const h = await startBridge({ port: PORT, root, env: { AUTODOM_LINK_TOKEN_MS: String(LIFE) } });
  try {
    const first = (await secretOf(PORT)).token;
    const lockFile = path.join(root, "tmp", `autodom-bridge-${PORT}.json`);
    const inLock = () => JSON.parse(fs.readFileSync(lockFile, "utf8")).token;
    check("both files hold the same token", inLock() === first);
    let next = first;
    for (let i = 0; i < 100 && next === first; i++) await sleep(100), (next = (await secretOf(PORT)).token);
    check("after its life time there is a new one", next !== first);
    for (let i = 0; i < 20 && inLock() !== next; i++) await sleep(50);
    check("in both files", inLock() === next);
    check("who has just read the old one still gets in", (await upgrade(PORT, { Authorization: `Bearer ${first}` })) === 101);
    check("a link that is open stays open", h.ws.readyState === 1 && (await h.call("list_tabs")).success === true);
  } finally {
    await h.stop();
  }
}

async function revoke() {
  const { revokeBridge } = await import("../bridge-client.js");
  const PORT = 19884;
  const root = makeRoot();
  const h = await startBridge({ port: PORT, root });
  const second = await startBridge({ port: PORT, root, link: false });
  try {
    for (let i = 0; i < 100 && !/Bridge role: proxy/.test(second.err); i++) await sleep(100);
    check("a second program works through the first", (await second.call("list_tabs")).success === true);
    const old = (await secretOf(PORT)).token;

    const outsider = await linkBrowser(PORT);
    outsider.send(JSON.stringify({ type: "KEEPALIVE", instanceId: "inst_other" }));
    const answer = new Promise((r) => outsider.on("message", (d) => ((m) => m.type === "BRIDGE_REVOKE_RESULT" && r(m))(JSON.parse(String(d)))));
    outsider.send(JSON.stringify({ type: "BRIDGE_REVOKE", id: 1 }));
    check("a browser cannot revoke", (await Promise.race([answer, sleep(1500)]))?.ok === false && (await secretOf(PORT)).token === old);

    // From now on the browser takes calls and answers none.
    h.ws.removeAllListeners("message");
    const held = new Promise((r) => h.ws.on("message", (d) => JSON.parse(String(d)).type === "TOOL_CALL" && r()));
    const running = second.call("get_page_info").then((r) => r, (e) => ({ error: e.message }));
    await held;
    const t0 = Date.now();
    const res = await revokeBridge(PORT);
    check("revoked: says how many were cut off", res.ok === true && res.browsers === 2 && res.programs === 1, res);
    await sleep(500);
    check("every link is closed", h.ws.readyState === 3 && outsider.readyState === 3);
    const now = (await secretOf(PORT)).token;
    check("there is a new token, and the old one is dead at once", now !== old && (await upgrade(PORT, { Authorization: `Bearer ${old}` })) === 401);
    const ended = await Promise.race([running, sleep(15000).then(() => null)]);
    check(`a call that was running ends with an error (${Date.now() - t0} ms)`, /revoked/.test(ended?.error), ended);

    const again = await linkBrowser(PORT);
    again.send(JSON.stringify({ type: "KEEPALIVE", instanceId: "inst_harness", browser: { name: "Fake", hasWindow: true }, features: ["domains", "approvals"] }));
    again.on("message", (d) => {
      const m = JSON.parse(String(d));
      if (m.type === "TOOL_CALL") again.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: { success: true, again: true } }));
    });
    const after = await second.call("list_tabs");
    check("the second program is back by itself and works", after.again === true, after);
    check("no token in the output", ![h.err, second.err].some((e) => e.includes(old) || e.includes(now)));
    again.terminate();
  } finally {
    await second.stop({ keepRoot: true });
    await h.stop();
  }

  const fixed = await startBridge({ port: 19885, env: { AUTODOM_TOKEN: "set-by-the-user" }, link: false });
  try {
    await secretOf(19885);
    const res = await revokeBridge(19885);
    check("a token the user set is not changed, and the answer says what to do", res.ok === false && /AUTODOM_TOKEN/.test(res.error), res);
  } finally {
    await fixed.stop();
  }
  const none = await revokeBridge(19886);
  check("no server: said so", none.ok === false, none);
}

(async () => {
  await Promise.all([link(), olderExtension(), tokenEnds(), revoke()]);
  done();
})().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
