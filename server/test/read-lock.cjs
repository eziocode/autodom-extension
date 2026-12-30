// The lock file of the bridge a test has started, as soon as it is there. A busy machine can
// need several seconds for that, so no fixed pause is right. Blocks: the callers do nothing else.
const fs = require("fs");

module.exports = function readLock(file, timeoutMs = 20000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      if (Date.now() > until) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
};
