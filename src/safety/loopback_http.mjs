import crypto from "node:crypto";

/**
 * Loopback-only guards for a stateless MCP `2026-07-28` Streamable HTTP endpoint (zero deps, node:http).
 * Five controls: (1) loopback bind, (2) Host allowlist (DNS rebinding), (3) Origin validation,
 * (4) conditional Sec-Fetch-Site blocklist, (5) Bearer auth + Content-Type + header/body parity.
 * Pure functions: they never open sockets and never emit CORS headers.
 */

export const LOOPBACK_BIND_HOSTS = Object.freeze(["127.0.0.1", "::1"]);
export const LOOPBACK_HOST_ALLOWLIST = Object.freeze(["127.0.0.1", "localhost", "[::1]"]);
export const BLOCKED_SEC_FETCH_SITES = Object.freeze(["cross-site", "same-site"]);
export const HEADER_MISMATCH_CODE = -32020;
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze(["2026-07-28", "2025-11-25", "2025-06-18"]);

const PORT_RE = /^\d{1,5}$/;

/**
 * Asserts a strict loopback bind host. Never accepts 0.0.0.0, "::", "localhost", or an omitted host.
 * @returns {string} the validated host, safe to pass to server.listen(port, host).
 */
export function assertLoopbackBindHost(host) {
  if (typeof host !== "string" || !LOOPBACK_BIND_HOSTS.includes(host)) {
    const err = new Error(
      `Loopback HTTP must bind explicitly to ${LOOPBACK_BIND_HOSTS.map((h) => `'${h}'`).join(" or ")}; refused host: ${
        typeof host === "string" ? JSON.stringify(host) : String(host)
      }.`
    );
    err.code = "LOOPBACK_BIND_REQUIRED";
    throw err;
  }
  return host;
}

/**
 * Splits an RFC 9110 `Host` value (`uri-host [":" port]`) and lowercases the host (RFC 9110 section 4.2.3).
 * Returns null when malformed. IPv6 literals keep their brackets, e.g. "[::1]".
 */
export function normalizeHostHeader(value) {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (!v) return null;
  let host;
  let port;
  if (v.startsWith("[")) {
    const end = v.indexOf("]");
    if (end < 0) return null;
    host = v.slice(0, end + 1);
    const rest = v.slice(end + 1);
    if (rest) {
      if (!rest.startsWith(":")) return null;
      port = rest.slice(1);
    }
  } else {
    const idx = v.indexOf(":");
    if (idx >= 0) {
      if (v.indexOf(":", idx + 1) >= 0) return null;
      host = v.slice(0, idx);
      port = v.slice(idx + 1);
    } else {
      host = v;
    }
  }
  if (!host) return null;
  if (port !== undefined && (!PORT_RE.test(port) || Number(port) > 65535)) return null;
  return host.toLowerCase();
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== "object") return undefined;
  if (typeof headers.get === "function") {
    const v = headers.get(name);
    return v === null ? undefined : v;
  }
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return undefined;
}

function reject(status, message, extra = {}) {
  return { ok: false, status, error: message, headers: {}, ...extra };
}

function headerMismatch(body, header, detail) {
  const id =
    body && typeof body === "object" && !Array.isArray(body) && (typeof body.id === "string" || typeof body.id === "number")
      ? body.id
      : null;
  return {
    ok: false,
    status: 400,
    error: `HeaderMismatch: ${detail}`,
    headers: { "Content-Type": "application/json" },
    jsonrpc: {
      jsonrpc: "2.0",
      id,
      error: { code: HEADER_MISMATCH_CODE, message: `HeaderMismatch: ${detail}`, data: { header } },
    },
  };
}

function isLoopbackOrigin(origin) {
  if (origin === "null") return false;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.pathname !== "" && url.pathname !== "/") return false;
  return LOOPBACK_HOST_ALLOWLIST.includes(url.hostname.toLowerCase());
}

/** Constant-time Bearer comparison. Both sides are SHA-256 hashed first so lengths are always equal. */
export function timingSafeBearerEqual(provided, expected) {
  const a = crypto.createHash("sha256").update(String(provided), "utf8").digest();
  const b = crypto.createHash("sha256").update(String(expected), "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

function nameFromBody(body) {
  const method = body.method;
  const params = body.params && typeof body.params === "object" ? body.params : {};
  if (method === "tools/call" || method === "prompts/get") return typeof params.name === "string" ? params.name : undefined;
  if (method === "resources/read") return typeof params.uri === "string" ? params.uri : undefined;
  return undefined;
}

/**
 * Validates one inbound loopback HTTP request.
 * @param {{method?: string, headers?: object}} req  node:http IncomingMessage-like (headers lowercased) or Headers.
 * @param {string} expectedBearerToken  required non-empty secret; misconfiguration throws (fail closed).
 * @param {object|string|undefined} body  parsed JSON-RPC body (or its raw JSON text) for header parity checks.
 * @returns {{ok: true, status: 200, headers: {}} | {ok: false, status: number, error: string, headers: object, jsonrpc?: object}}
 *   Never contains Access-Control-* headers.
 */
export function validateLoopbackHttpRequest(req, expectedBearerToken, body) {
  if (typeof expectedBearerToken !== "string" || expectedBearerToken.length === 0) {
    const err = new Error("validateLoopbackHttpRequest requires a non-empty expected Bearer token.");
    err.code = "LOOPBACK_TOKEN_REQUIRED";
    throw err;
  }
  const headers = req?.headers;
  const method = typeof req?.method === "string" ? req.method.toUpperCase() : "";

  // Control 2: Host allowlist (DNS rebinding defense).
  const rawHost = getHeader(headers, "host");
  const host = normalizeHostHeader(rawHost);
  if (host === null || !LOOPBACK_HOST_ALLOWLIST.includes(host)) {
    return reject(403, "Forbidden: Host header is not a loopback host.");
  }

  // Control 3: Origin validation (absent Origin is allowed for non-browser CLI hosts).
  const rawOrigin = getHeader(headers, "origin");
  if (rawOrigin !== undefined) {
    if (typeof rawOrigin !== "string" || !isLoopbackOrigin(rawOrigin.trim())) {
      return reject(403, "Forbidden: Origin is null or not a loopback origin.");
    }
  }

  // Control 4: conditional Sec-Fetch-Site blocklist. same-origin and absent are both allowed.
  const rawSite = getHeader(headers, "sec-fetch-site");
  if (rawSite !== undefined) {
    const site = typeof rawSite === "string" ? rawSite.trim().toLowerCase() : "";
    if (typeof rawSite !== "string" || BLOCKED_SEC_FETCH_SITES.includes(site)) {
      return reject(403, "Forbidden: cross-site browser request.");
    }
  }

  // Control 5a: Bearer auth, constant-time.
  const auth = getHeader(headers, "authorization");
  const match = typeof auth === "string" ? /^Bearer[ \t]+(\S+)$/i.exec(auth.trim()) : null;
  if (!match || !timingSafeBearerEqual(match[1], expectedBearerToken)) {
    return reject(401, "Unauthorized: missing or invalid Bearer token.", {
      headers: { "WWW-Authenticate": "Bearer" },
    });
  }

  // Control 5b: method and Content-Type.
  if (method !== "POST") {
    return reject(405, "Method Not Allowed: stateless MCP endpoint accepts POST only.", { headers: { Allow: "POST" } });
  }
  const ct = getHeader(headers, "content-type");
  const mediaType = typeof ct === "string" ? ct.split(";")[0].trim().toLowerCase() : "";
  if (mediaType !== "application/json") {
    return reject(415, "Unsupported Media Type: Content-Type must be application/json.");
  }

  // Control 5c: header-to-body parity (SEP-2243). Checked only for headers that are present.
  const pv = getHeader(headers, "mcp-protocol-version");
  const mm = getHeader(headers, "mcp-method");
  const mn = getHeader(headers, "mcp-name");
  const parityHeaders = [pv, mm, mn];
  if (parityHeaders.some((v) => v !== undefined && typeof v !== "string")) {
    return headerMismatch(body, "mcp-*", "duplicate or invalid MCP header values");
  }
  if (pv !== undefined || mm !== undefined || mn !== undefined) {
    let parsed = body;
    if (typeof body === "string") {
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = undefined;
      }
    }
    const isObj = parsed && typeof parsed === "object" && !Array.isArray(parsed);
    if (pv !== undefined) {
      if (!SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(pv.trim())) {
        return headerMismatch(parsed, "mcp-protocol-version", "unsupported MCP-Protocol-Version");
      }
      const bodyVersion = isObj && parsed.params && typeof parsed.params === "object" ? parsed.params.protocolVersion : undefined;
      if (typeof bodyVersion === "string" && bodyVersion !== pv.trim()) {
        return headerMismatch(parsed, "mcp-protocol-version", "MCP-Protocol-Version differs from body protocolVersion");
      }
    }
    if (mm !== undefined) {
      if (!isObj || typeof parsed.method !== "string" || parsed.method !== mm.trim()) {
        return headerMismatch(parsed, "mcp-method", "Mcp-Method differs from body method");
      }
    }
    if (mn !== undefined) {
      const bodyName = isObj ? nameFromBody(parsed) : undefined;
      if (bodyName === undefined || bodyName !== mn.trim()) {
        return headerMismatch(parsed, "mcp-name", "Mcp-Name differs from body name");
      }
    }
  }

  return { ok: true, status: 200, headers: {} };
}
