// Loaded into a test's server with NODE_OPTIONS=--require: every write to a file, as it
// happens, goes to the file RECORD_WRITES too. What is written and removed again is there.
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const { appendFileSync } = fs;
const to = process.env.RECORD_WRITES;
let busy = false; // appendFileSync() calls the others
const note = (path, data) => {
  if (busy) return;
  busy = true;
  try {
    appendFileSync(to, `${JSON.stringify({ path: String(path), text: Buffer.isBuffer(data) || ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("latin1") : String(data ?? "") })}\n`);
  } catch (_) {}
  busy = false;
};
const paths = new Map(); // fd → path
const before = (owner, name, look) => {
  const real = owner[name];
  owner[name] = function (...args) {
    look(args, this);
    return real.apply(this, args);
  };
};
if (to) {
  for (const name of ["writeFileSync", "appendFileSync", "writeFile", "appendFile"]) before(fs, name, ([path, data]) => note(paths.get(path) ?? path, data));
  for (const name of ["writeFile", "appendFile"]) before(fs.promises, name, ([path, data]) => note(path?.fd !== undefined ? paths.get(path.fd) : path, data));
  before(fs, "writeSync", ([fd, data]) => fd > 2 && note(paths.get(fd) ?? fd, data));
  const { openSync, createWriteStream } = fs;
  fs.openSync = (path, ...rest) => {
    const fd = openSync(path, ...rest);
    paths.set(fd, path);
    return fd;
  };
  fs.createWriteStream = (path, ...rest) => {
    const stream = createWriteStream(path, ...rest);
    before(stream, "write", ([data]) => note(path, data));
    return stream;
  };
  const { open } = fs.promises;
  fs.promises.open = async (path, ...rest) => {
    const file = await open(path, ...rest);
    for (const name of ["write", "writeFile", "appendFile"]) before(file, name, ([data]) => note(path, data));
    return file;
  };
  syncBuiltinESMExports();
}
