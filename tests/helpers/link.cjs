// Links to a test server the way the real parts do.
//
//   const ws = await linkBrowser(port)     the extension, with the proof the native helper makes
//   const ws = await linkProgram(port)     a program that holds the server's token
//
// Give `token` when the server has other home and temp folders than this process.
// Both resolve once the server has let the socket in; put message handlers on after that.
const WebSocket = require("../../server/node_modules/ws");

const ORIGIN = "chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf";
const auth = () => import("../../server/link-auth.js");

async function secretOf(port, waitMs = 15000) {
  const { readBridgeSecret } = await auth();
  for (const end = Date.now() + waitMs; ; await new Promise((r) => setTimeout(r, 50))) {
    const secret = await readBridgeSecret(port);
    if (secret) return secret;
    if (Date.now() > end) throw new Error(`no server's token for port ${port}`);
  }
}

// answer: (challenge, right) => the LINK_PROOF frame to send; the default is the right one.
async function linkBrowser(port, { token: given, origin = ORIGIN, headers = {}, answer = (_c, right) => right } = {}) {
  const { linkProof, newChallenge } = await auth();
  const token = given ?? (await secretOf(port)).token;
  const mine = newChallenge();
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin, headers });
  ws.on("error", () => {});
  return new Promise((resolve, reject) => {
    const onMessage = (data) => {
      const m = JSON.parse(String(data));
      if (m.type === "LINK_CHALLENGE") {
        const right = { type: "LINK_PROOF", challenge: mine, proof: linkProof(token, "browser", { port, origin, challenge: m.challenge }) };
        const frame = answer(m.challenge, right);
        if (frame) ws.send(typeof frame === "string" ? frame : JSON.stringify(frame));
      } else if (m.type === "LINK_OK") {
        ws.off("message", onMessage);
        if (m.proof === linkProof(token, "server", { port, origin, challenge: mine })) resolve(ws);
        else reject(new Error("the server's proof is wrong"));
      }
    };
    ws.on("message", onMessage);
    ws.on("close", (code, reason) => reject(Object.assign(new Error(`closed ${code} ${reason}`), { code })));
    ws.on("unexpected-response", (_req, res) => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })));
  });
}

async function linkProgram(port, { token } = {}) {
  const bearer = token ?? (await secretOf(port)).token;
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Authorization: `Bearer ${bearer}` } });
  return new Promise((resolve, reject) => {
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

module.exports = { ORIGIN, linkBrowser, linkProgram, secretOf };
