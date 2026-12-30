// `autodom revoke`: gives every running AutoDOM server of this user a new token. Who holds the old
// one is cut off; AutoDOM's own parts read the new one and link again by themselves.
import { revokeBridge } from "../bridge-client.js";
import { runningPorts } from "../link-auth.js";

const count = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** @returns {Promise<number>} the exit code: 1 when a server could not do it */
export async function runRevoke({ port = null, ports = runningPorts, revoke = revokeBridge, log }) {
  const targets = port ? [port] : await ports();
  if (!targets.length) {
    log("No AutoDOM server is running. Each one makes a new token when it starts, so there is nothing to revoke.");
    return 0;
  }
  let failed = false;
  for (const p of targets) {
    const res = await revoke(p);
    if (res?.ok) {
      log(`  ✓ Server on port ${p}: new token. Closed the links of ${count(res.browsers, "browser")} and ${count(res.programs, "program")}.`);
    } else {
      failed = true;
      log(`  ✗ Server on port ${p}: ${res?.error || "failed"}`);
    }
  }
  if (!failed) log("Your browsers and AI tools link again by themselves.");
  return failed ? 1 : 0;
}
