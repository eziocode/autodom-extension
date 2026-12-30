// Who may talk to the optional HTTP ports (the REST API and MCP over HTTP).
// Both sit behind the same three checks, in this order:
//
//   1. Host    must be loopback, so a domain name pointed at 127.0.0.1 gets nothing.
//   2. Origin  absent (curl, an SDK), this extension, or a loopback page. Any other
//              page is refused before it can read or run anything.
//   3. Token   Authorization: Bearer <AUTODOM_HTTP_TOKEN>. A port started without a
//              token answers 401 to everyone and says what to set. A token in the URL
//              is not accepted: URLs end up in logs and shell history.

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Whether a Host header names this machine. A missing or unreadable one does not. */
export function isLoopbackHost(host) {
  try {
    return LOOPBACK_HOSTS.has(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

const ALLOW_HEADERS =
  "Content-Type, Accept, Authorization, MCP-Protocol-Version, Mcp-Method, Mcp-Name, traceparent, tracestate, baggage";

export const HTTP_BODY_LIMIT = 4 * 1024 * 1024;

export function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), ...headers });
  res.end(text);
}

function isLoopbackPage(origin) {
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && LOOPBACK_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/**
 * @param {object} deps
 * @param {string} deps.token  the configured token; empty refuses every call
 * @param {(origin: string) => boolean} deps.isAllowedOrigin  the extension's own origins
 * @param {(req, res) => boolean} deps.validateHost  answers 403 itself when it refuses
 * @param {(a: string, b: string) => boolean} deps.tokenEquals  constant-time compare
 */
export function createHttpGuard({ token, isAllowedOrigin, validateHost, tokenEquals }) {
  const expected = String(token || "").trim();
  return {
    /** Host, Origin and CORS preflight. False: the request has been answered. */
    admit(req, res) {
      if (!validateHost(req, res)) return false;
      const origin = req.headers.origin;
      if (origin !== undefined) {
        if (!isAllowedOrigin(origin) && !isLoopbackPage(origin)) {
          sendJson(res, 403, { error: "Origin is not allowed" });
          return false;
        }
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", ALLOW_HEADERS);
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return false;
      }
      return true;
    },

    /** The bearer token. False: the request has been answered. */
    authorize(req, res) {
      const given = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization || "")?.[1];
      if (expected && given && tokenEquals(given, expected)) return true;
      sendJson(
        res,
        401,
        {
          error: expected
            ? "Unauthorized. Send: Authorization: Bearer <AUTODOM_HTTP_TOKEN>"
            : "This port has no token, so it accepts no calls. Set AUTODOM_HTTP_TOKEN to a long random value for the AutoDOM server, restart it, and send: Authorization: Bearer <that value>",
        },
        { "WWW-Authenticate": "Bearer" },
      );
      return false;
    },
  };
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** The request body as a JSON object ({} when empty). Rejects with .status 400 or 413. */
export function readJsonBody(req, { limit = HTTP_BODY_LIMIT } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= limit) return chunks.push(chunk);
      req.pause();
      reject(httpError(413, `Body is larger than ${limit} bytes`));
    });
    req.on("error", (err) => reject(httpError(400, err.message)));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve({});
      let value;
      try {
        value = JSON.parse(text);
      } catch {
        return reject(httpError(400, "Invalid JSON body"));
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return reject(httpError(400, "The body must be a JSON object"));
      }
      resolve(value);
    });
  });
}
