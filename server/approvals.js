// Actions waiting for the user's approval.
//
// A held call runs only after the user said yes: in the MCP client's own prompt
// (elicitation), or in the side panel of the linked browser. What the agent says never
// counts: confirm_action waits here for the user's answer.
//
//   const id = approvals.hold({ tool, ... })   null when too many wait already
//   await approvals.wait(id, { ms, signal })   "waiting" | "approved" | "rejected" | "gone"
//   approvals.take(id)                         the held call, once, if it was approved
import { randomInt } from "node:crypto";

export const APPROVAL_TTL_MS = 5 * 60 * 1000;
// More than a person would read. A client that keeps asking gets a refusal.
export const MAX_WAITING = 20;
// Of these for one session (`call.owner`), so that one cannot use up the others' room.
export const MAX_PER_OWNER = 10;

/**
 * @param {object} [o]
 * @param {(id: number, hold: object) => void} [o.onEnd]  a hold is over (answered inline, taken, expired, dropped)
 */
export function createApprovals({ ttlMs = APPROVAL_TTL_MS, maxWaiting = MAX_WAITING, maxPerOwner = MAX_PER_OWNER, onEnd = () => {} } = {}) {
  const holds = new Map();

  function end(id) {
    const h = holds.get(id);
    if (!h) return null;
    holds.delete(id);
    clearTimeout(h.timer);
    for (const wake of [...h.wakes]) wake();
    onEnd(id, h.call);
    return h;
  }

  return {
    hold(call) {
      const waiting = [...holds.values()].filter((h) => h.state === "waiting");
      if (waiting.length >= maxWaiting || waiting.filter((h) => h.call.owner === call.owner).length >= Math.min(maxPerOwner, maxWaiting)) return null;
      // Random, so that ids of several AutoDOM servers in one browser never meet.
      let id;
      do id = randomInt(1e8, 1e10);
      while (holds.has(id));
      const timer = setTimeout(() => end(id), ttlMs);
      timer.unref?.();
      holds.set(id, { call, state: "waiting", timer, wakes: new Set(), expiresAt: Date.now() + ttlMs });
      return id;
    },

    get(id) {
      const h = holds.get(id);
      return h ? { ...h.call, state: h.state, expiresAt: h.expiresAt } : null;
    },

    /** The user's answer. Only the first one counts. `shown`: the page they were shown, { site, tabId }: goes with the call. */
    decide(id, approved, shown) {
      const h = holds.get(id);
      if (!h || h.state !== "waiting") return false;
      h.state = approved === true ? "approved" : "rejected";
      if (shown) h.call.shown = shown;
      for (const wake of [...h.wakes]) wake();
      return true;
    },

    async wait(id, { ms, signal } = {}) {
      const h = holds.get(id);
      if (h?.state === "waiting" && !signal?.aborted) {
        await new Promise((resolve) => {
          const done = () => {
            h.wakes.delete(done);
            clearTimeout(timer);
            signal?.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, ms);
          h.wakes.add(done);
          signal?.addEventListener("abort", done, { once: true });
        });
      }
      return holds.get(id)?.state ?? "gone";
    },

    /** The approved call, exactly once. null while it is not approved. */
    take(id) {
      return holds.get(id)?.state === "approved" ? end(id).call : null;
    },

    /** End a hold without running it. Returns the call it held, or null. */
    drop(id) {
      return end(id)?.call ?? null;
    },

    /** Its session is over: nothing of it may run any more, approved or not. */
    dropOwner(owner) {
      for (const [id, h] of holds) if (h.call.owner === owner) end(id);
    },

    /** How many are not over yet, answered or not. */
    size: () => holds.size,

    waiting() {
      return [...holds].filter(([, h]) => h.state === "waiting").map(([id]) => id);
    },
  };
}
