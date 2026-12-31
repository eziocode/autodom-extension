// Where questions to an AI provider may go. They carry the user's key and the text of the page,
// so they go over https or stay on this machine. Ollama takes no key and often runs on another
// machine of the same network, so there plain http is fine too.
//
// The extension calls providers as well and cannot load this file:
// extension/background/providers.js has the same function (tests/provider-url.test.mjs).

/** Why this address is not used, or null. `key`: the provider gets an API key. Empty: the default one. */
export function providerUrlProblem(raw, { key = true } = {}) {
  const text = String(raw || "").trim();
  if (!text) return null;
  let url = null;
  try {
    url = new URL(text);
  } catch {}
  if (url?.protocol === "https:") return null;
  const host = (url?.hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
  const here = /^(localhost|.+\.localhost|127(\.\d+){3}|0\.0\.0\.0|::1)$/.test(host);
  const near = /^(10(\.\d+){3}|192\.168(\.\d+){2}|172\.(1[6-9]|2\d|3[01])(\.\d+){2}|f[cd][0-9a-f:]+|[^.:]+|[^.]+\.local)$/.test(host);
  if (url?.protocol === "http:" && (here || (!key && near))) return null;
  return `${text} is not used: ${key ? "your API key and " : ""}the text of your pages would travel unencrypted. Use an https:// address, or one on this machine.`;
}
