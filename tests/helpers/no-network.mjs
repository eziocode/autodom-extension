// Load it where nothing may leave this computer: a request or a connection to another one throws, here
// and in the Node processes that the test starts.
import net from "node:net";
import { fileURLToPath } from "node:url";

const local = (host) => !host || ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host);
const refuse = (where) => {
  throw new Error(`a test tried to reach ${where}`);
};
const { connect } = net.Socket.prototype;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof o === "object" ? o?.host : typeof args[1] === "string" ? args[1] : undefined;
  if (!local(host)) refuse(host);
  return connect.apply(this, args);
};
const { fetch } = globalThis;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (["http:", "https:"].includes(url.protocol) && !local(url.hostname)) refuse(url.hostname);
  return fetch(input, init);
};

const self = `--import "${new URL(import.meta.url).href}"`;
if (!(process.env.NODE_OPTIONS ?? "").includes(self)) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} ${self}`.trim();
export const file = fileURLToPath(import.meta.url);
