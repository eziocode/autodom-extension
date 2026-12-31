/**
 * AutoDOM: is the server on the port ours, and does it know that we are?
 *
 * Any program can listen on the port, and any program can claim to be this extension. So
 * nothing the server sends counts before both sides have proven that they know the
 * server's token, which only programs of this user can read. The extension never sees the token:
 * its native helper answers the server's challenge and says what the server has to answer to ours.
 *
 *   server     LINK_CHALLENGE { challenge }
 *   extension  LINK_PROOF     { proof, challenge }
 *   server     LINK_OK        { proof }
 *
 * A server from before this sends no challenge. It is not linked: it can only be asked for
 * its version and told to update itself.
 *
 * Pure: no chrome.* and no socket. Exposed as globalThis.AutoDOMLinkProof.
 */
(function () {
  const OLD_SERVER_AFTER_MS = 1500; // a newer one sends its challenge at once
  const ANSWER_MS = 10000;
  const FROM_OLD_SERVER = new Set(["BRIDGE_STATUS_RESPONSE", "SELF_UPDATE_PROGRESS", "SELF_UPDATE_RESULT"]);

  function newChallenge() {
    return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  /**
   * One per socket. receive(message) says whether the message may be handled.
   * Exactly one of onLinked, onOldServer and onRefused(why, { helper }) is called, unless end() comes first.
   * helper: "missing", "old" (it does not know the command) or "ok".
   */
  function openLink({ port, send, askHelper, onLinked, onOldServer, onRefused, setTimer = setTimeout, clearTimer = clearTimeout }) {
    let state = "waiting"; // → asking → proving → linked; or old, refused, ended
    let expect = null;
    let timer = setTimer(() => {
      state = "old";
      onOldServer();
    }, OLD_SERVER_AFTER_MS);

    const next = (to, ms) => {
      clearTimer(timer);
      timer = ms ? setTimer(() => refuse("The AutoDOM server did not finish the link."), ms) : null;
      state = to;
    };
    const refuse = (why, facts = {}) => {
      if (state === "ended" || state === "refused") return;
      next("refused");
      onRefused(why, { helper: "ok", ...facts });
    };

    async function prove(challenge) {
      next("asking", ANSWER_MS);
      const mine = newChallenge();
      const res = await askHelper("link-token", { port, challenge, mine }).catch(() => null);
      if (state !== "asking") return;
      if (res?.ok !== true || typeof res.proof !== "string" || typeof res.expect !== "string") {
        const helper = res?.unavailable ? "missing" : /unknown cmd/i.test(res?.error || "") ? "old" : "ok";
        return refuse(res?.error || "The AutoDOM helper gave no answer.", { helper });
      }
      expect = res.expect;
      next("proving", ANSWER_MS);
      send({ type: "LINK_PROOF", proof: res.proof, challenge: mine });
    }

    return {
      state: () => state,
      receive(message) {
        if (state === "linked") return true;
        if (state === "old") return FROM_OLD_SERVER.has(message?.type);
        if (state === "waiting" && message?.type === "LINK_CHALLENGE") {
          void prove(message.challenge);
        } else if (state === "proving" && message?.type === "LINK_OK" && message.proof === expect) {
          next("linked");
          onLinked();
        } else {
          refuse("The program on this port did not prove that it is your AutoDOM server.");
        }
        return false;
      },
      end() {
        next("ended");
      },
    };
  }

  globalThis.AutoDOMLinkProof = { openLink, OLD_SERVER_AFTER_MS };
})();
