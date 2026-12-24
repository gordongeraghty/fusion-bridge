import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

const BLOCKED_METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "instance-data.ec2.internal",
]);

function normalizeHostname(rawHostname) {
  if (typeof rawHostname !== "string") {
    return "";
  }
  let host = rawHostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  const zoneIdx = host.indexOf("%");
  if (zoneIdx !== -1) {
    host = host.slice(0, zoneIdx);
  }
  return host;
}

function parseIpv4Octets(host) {
  if (net.isIPv4(host)) {
    const parts = host.split(".").map((part) => Number(part));
    if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      return parts;
    }
  }
  return null;
}

function parseIpv6Hextets(host) {
  if (!net.isIPv6(host)) {
    return null;
  }

  let working = host;
  // Convert trailing dotted-quad IPv4 inside IPv6 (e.g. ::ffff:a.b.c.d) into two hex groups
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const ipv4Part = working.slice(lastColon + 1);
    const octets = parseIpv4Octets(ipv4Part);
    if (!octets) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = working.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }

  const head = doubleColonParts[0] ? doubleColonParts[0].split(":") : [];
  const tail =
    doubleColonParts.length === 2 && doubleColonParts[1] ? doubleColonParts[1].split(":") : [];
  const missing = 8 - (head.length + tail.length);
  if ((doubleColonParts.length === 1 && missing !== 0) || missing < 0) {
    return null;
  }

  const full = [...head, ...Array(missing).fill("0"), ...tail];
  if (full.length !== 8) {
    return null;
  }

  const hextets = full.map((h) => Number.parseInt(h, 16));
  if (hextets.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) {
    return null;
  }
  return hextets;
}

function isMetadataOrPrivateIpv4Octets([a, b, c]) {
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT & cloud metadata range
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud IMDSv1 range
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF reserved
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

/**
 * Returns the IPv4 octets embedded in an IPv6 address for the IPv4-mapped (::ffff:0:0/96),
 * IPv4-translated (::ffff:0:0:0/96), IPv4-compatible (::/96), well-known NAT64 (64:ff9b::/96),
 * and 6to4 (2002::/16) formats, else null.
 * Callers must handle :: and ::1 first or accept them as 0.0.0.0 and 0.0.0.1.
 */
function extractEmbeddedIpv4Octets(v6) {
  const toOctets = (hi, lo) => [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  if (v6[0] === 0x2002) {
    return toOctets(v6[1], v6[2]);
  }
  const zeroBetween = (from, to) => v6.slice(from, to).every((h) => h === 0);
  const isMappedOrCompatible = zeroBetween(0, 5) && (v6[5] === 0xffff || v6[5] === 0);
  const isTranslated = zeroBetween(0, 4) && v6[4] === 0xffff && v6[5] === 0;
  const isNat64 = v6[0] === 0x64 && v6[1] === 0xff9b && zeroBetween(2, 6);
  return isMappedOrCompatible || isTranslated || isNat64 ? toOctets(v6[6], v6[7]) : null;
}

function isLoopbackHost(rawHostname) {
  const host = normalizeHostname(rawHostname);
  if (!host) {
    return false;
  }
  if (host === "localhost") {
    return true;
  }
  const v4 = parseIpv4Octets(host);
  if (v4) {
    return v4[0] === 127;
  }
  const v6 = parseIpv6Hextets(host);
  if (v6) {
    return (
      v6[0] === 0 &&
      v6[1] === 0 &&
      v6[2] === 0 &&
      v6[3] === 0 &&
      v6[4] === 0 &&
      v6[5] === 0 &&
      v6[6] === 0 &&
      v6[7] === 1
    );
  }
  return false;
}

/**
 * Checks whether a URL targets a local loopback interface (localhost, 127.0.0.0/8, [::1]).
 * @param {string | URL} rawUrl
 * @returns {boolean}
 */
export function isLoopbackUrl(rawUrl) {
  let parsed;
  try {
    parsed = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl).trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  return isLoopbackHost(parsed.hostname);
}

/**
 * Checks whether a hostname is a cloud metadata endpoint or private/link-local/reserved IP.
 * Covers 169.254.0.0/16 cloud IMDSv1, 100.64.0.0/10 CGNAT metadata, fd00:ec2::254, metadata.google.internal, RFC1918, ULA, and link-local ranges.
 * @param {string} hostname
 * @returns {boolean}
 */
export function isMetadataOrPrivateIp(hostname) {
  if (typeof hostname !== "string" || hostname.trim().length === 0) {
    return false;
  }

  let candidate = hostname.trim();
  if (candidate.includes("://")) {
    try {
      candidate = new URL(candidate).hostname;
    } catch {
      // keep raw candidate
    }
  }

  const host = normalizeHostname(candidate);
  if (!host) {
    return false;
  }

  if (BLOCKED_METADATA_HOSTNAMES.has(host) || host.endsWith(".google.internal")) {
    return true;
  }

  // Try canonicalizing non-standard numeric/hex IPv4 strings via URL parser if not plain hostname
  let v4 = parseIpv4Octets(host);
  if (!v4 && /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){0,3}$/i.test(host)) {
    try {
      const canonicalHost = normalizeHostname(new URL(`http://${host}`).hostname);
      v4 = parseIpv4Octets(canonicalHost);
    } catch {
      // ignore invalid numeric host
    }
  }
  if (v4) {
    return isMetadataOrPrivateIpv4Octets(v4);
  }

  const v6 = parseIpv6Hextets(host);
  if (v6) {
    const allZero = v6.every((h) => h === 0);
    if (allZero) return true; // :: unspecified

    if (isLoopbackHost(host)) return false; // ::1 is governed by allowLoopback

    // Judge IPv4-mapped, IPv4-translated, IPv4-compatible, NAT64, and 6to4 addresses by the IPv4 inside them.
    // The prefixes are not blocked outright: DNS64 networks return 64:ff9b:: plus a public IPv4.
    const embeddedOctets = extractEmbeddedIpv4Octets(v6);
    if (embeddedOctets) {
      // Block embedded loopback smuggling as well as private/metadata IPv4
      return embeddedOctets[0] === 127 || isMetadataOrPrivateIpv4Octets(embeddedOctets);
    }
    if (v6[0] === 0x64 && v6[1] === 0xff9b && v6[2] === 1) return true; // 64:ff9b:1::/48 local-use NAT64

    if ((v6[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local (includes fd00:ec2::254)
    if ((v6[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-Local
    if ((v6[0] & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
  }

  return false;
}

/**
 * Validates both local and remote base URLs against SSRF, scheme, credential, and metadata rules.
 * Requires https: for non-loopback URLs unless options.allowHttp === true.
 * @param {string | URL} rawUrl
 * @param {{ allowLoopback?: boolean, allowHttp?: boolean, allowPrivateNetwork?: boolean, throwOnError?: boolean }} options
 * @returns {{ ok: boolean, url?: URL, reason?: string }}
 */
export function validateBaseUrl(rawUrl, options = {}) {
  const fail = (reason) => {
    if (options.throwOnError) {
      const err = new Error(reason);
      err.code = "SSRF_BLOCKED";
      throw err;
    }
    return { ok: false, reason };
  };

  if (typeof rawUrl !== "string" && !(rawUrl instanceof URL)) {
    return fail("URL must be a non-empty string or URL instance.");
  }
  const rawStr = rawUrl instanceof URL ? rawUrl.toString() : rawUrl.trim();
  if (rawStr.length === 0) {
    return fail("URL cannot be empty.");
  }

  let parsed;
  try {
    parsed = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(rawStr);
  } catch {
    return fail(`Invalid URL: "${rawStr}".`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return fail(`Unsupported URL protocol "${parsed.protocol}"; only http: and https: are allowed.`);
  }

  if (parsed.username || parsed.password) {
    return fail("Embedded credentials in URLs are forbidden.");
  }

  const loopback = isLoopbackHost(parsed.hostname);
  if (loopback) {
    if (options.allowLoopback === false) {
      return fail(`Loopback target "${parsed.hostname}" is not allowed for remote endpoints.`);
    }
    return { ok: true, url: parsed };
  }

  if (!options.allowPrivateNetwork && isMetadataOrPrivateIp(parsed.hostname)) {
    return fail(`Blocked metadata or private network address "${parsed.hostname}".`);
  }

  if (parsed.protocol !== "https:" && !options.allowHttp) {
    return fail(
      `Refusing non-HTTPS remote URL "${rawStr}". Remote endpoints must use https://.`
    );
  }

  return { ok: true, url: parsed };
}

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

function defaultLookup(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

function makeAbortError(signal) {
  if (signal?.reason !== undefined) {
    return signal.reason;
  }
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  err.aborted = true;
  return err;
}

function normalizeRequestHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders) {
    return out;
  }
  if (typeof rawHeaders.forEach === "function") {
    rawHeaders.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(rawHeaders)) {
    for (const pair of rawHeaders) {
      if (Array.isArray(pair) && pair.length >= 2 && pair[1] !== undefined && pair[1] !== null) {
        out[String(pair[0])] = String(pair[1]);
      }
    }
    return out;
  }
  if (typeof rawHeaders === "object") {
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (value !== undefined && value !== null) {
        out[key] = Array.isArray(value) ? value.map(String) : String(value);
      }
    }
  }
  return out;
}

async function normalizeRequestBody(body, headers) {
  if (body === undefined || body === null) {
    return null;
  }
  if (typeof body === "string") {
    return Buffer.from(body, "utf8");
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(body);
  }
  if (body instanceof URLSearchParams) {
    const hasCt = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
    if (!hasCt) {
      headers["content-type"] = "application/x-www-form-urlencoded;charset=UTF-8";
    }
    return Buffer.from(body.toString(), "utf8");
  }
  if (typeof body.arrayBuffer === "function") {
    return Buffer.from(await body.arrayBuffer());
  }
  throw new TypeError("Unsupported request body type for SSRF-pinned fetch.");
}

/**
 * Resolves a validated hostname once and verifies every returned IP address against
 * loopback, private-network, link-local, and cloud-metadata rules. Fails closed if
 * DNS resolution throws or returns no addresses.
 *
 * @param {URL} validatedUrl
 * @param {{ allowLoopback?: boolean, allowPrivateNetwork?: boolean, lookupImpl?: (host: string) => Promise<Array<{ address: string, family?: number }> | { address: string, family?: number } | string> }} ssrfOptions
 * @returns {Promise<Array<{ address: string, family: number }>>}
 */
export async function resolveAndValidateAddresses(validatedUrl, ssrfOptions = {}) {
  const host = normalizeHostname(validatedUrl.hostname);
  if (!host) {
    const err = new Error("SSRF guard blocked request: empty hostname.");
    err.code = "SSRF_BLOCKED";
    throw err;
  }

  const literalFamily = net.isIP(host);
  if (literalFamily !== 0) {
    return [{ address: host, family: literalFamily }];
  }

  const lookupImpl = ssrfOptions.lookupImpl ?? defaultLookup;
  let addresses;
  try {
    addresses = await lookupImpl(host);
  } catch (err) {
    const dnsErr = err instanceof Error ? err : new Error(String(err));
    if (!dnsErr.code) {
      dnsErr.code = "SSRF_DNS_ERROR";
    }
    throw dnsErr;
  }

  const rawList = Array.isArray(addresses) ? addresses : addresses ? [addresses] : [];
  const pinnedEntries = [];
  for (const entry of rawList) {
    const rawAddress = typeof entry === "string" ? entry : entry?.address;
    if (typeof rawAddress !== "string") continue;
    const trimmedAddress = rawAddress.trim();
    if (!trimmedAddress) continue;
    const normalizedAddr = normalizeHostname(trimmedAddress);
    const ipVersion = net.isIP(normalizedAddr);
    if (ipVersion === 0) {
      const err = new Error(
        `SSRF guard blocked request: hostname "${host}" returned invalid address "${trimmedAddress}".`
      );
      err.code = "SSRF_BLOCKED";
      throw err;
    }
    const family =
      typeof entry === "object" && (entry.family === 4 || entry.family === 6)
        ? entry.family
        : ipVersion;
    pinnedEntries.push({ address: trimmedAddress, family });
  }

  if (pinnedEntries.length === 0) {
    const err = new Error(`SSRF guard blocked request: DNS lookup for "${host}" returned no addresses.`);
    err.code = "SSRF_BLOCKED";
    throw err;
  }

  const hostIsLoopback = isLoopbackHost(host);
  for (const entry of pinnedEntries) {
    const normalizedAddr = normalizeHostname(entry.address);
    const addrIsLoopback = isLoopbackHost(normalizedAddr);
    if (hostIsLoopback) {
      if (ssrfOptions.allowLoopback === false || !addrIsLoopback) {
        const err = new Error(
          `SSRF guard blocked request: loopback hostname "${host}" resolved to non-loopback address "${entry.address}".`
        );
        err.code = "SSRF_BLOCKED";
        throw err;
      }
      continue;
    }

    if (addrIsLoopback || (!ssrfOptions.allowPrivateNetwork && isMetadataOrPrivateIp(normalizedAddr))) {
      const err = new Error(
        `SSRF guard blocked request: hostname "${host}" resolves to blocked address "${entry.address}".`
      );
      err.code = "SSRF_BLOCKED";
      throw err;
    }
  }

  return pinnedEntries;
}

/**
 * Executes an HTTP/HTTPS request directly via node:http/node:https with a custom DNS
 * lookup pinned to pre-validated IP addresses, eliminating TOCTOU / DNS-rebinding windows
 * while preserving the original Host header and TLS SNI servername, and rejecting redirects.
 *
 * @param {URL} validatedUrl
 * @param {RequestInit} fetchOptions
 * @param {Array<{ address: string, family: number }>} pinnedEntries
 * @returns {Promise<Response>}
 */
export async function pinnedNodeFetch(validatedUrl, fetchOptions = {}, pinnedEntries = []) {
  if (!Array.isArray(pinnedEntries) || pinnedEntries.length === 0) {
    const err = new Error("SSRF guard blocked request: no pinned IP addresses provided.");
    err.code = "SSRF_BLOCKED";
    throw err;
  }

  const signal = fetchOptions.signal;
  if (signal?.aborted) {
    throw makeAbortError(signal);
  }

  const expectedHost = normalizeHostname(validatedUrl.hostname);
  const method = (fetchOptions.method || "GET").toUpperCase();
  const headers = normalizeRequestHeaders(fetchOptions.headers);
  const bodyBuf = await normalizeRequestBody(fetchOptions.body, headers);
  const transport = validatedUrl.protocol === "https:" ? https : http;

  const reqOptions = {
    protocol: validatedUrl.protocol,
    hostname: expectedHost,
    port: validatedUrl.port || undefined,
    path: `${validatedUrl.pathname}${validatedUrl.search}`,
    method,
    headers,
    signal,
    lookup(requestedHost, opts, cb) {
      if (typeof opts === "function") {
        cb = opts;
        opts = {};
      }
      if (normalizeHostname(requestedHost) !== expectedHost) {
        const err = new Error(`SSRF guard blocked unexpected DNS lookup for "${requestedHost}".`);
        err.code = "SSRF_BLOCKED";
        cb(err);
        return;
      }
      if (opts && opts.all) {
        cb(null, pinnedEntries);
      } else {
        cb(null, pinnedEntries[0].address, pinnedEntries[0].family);
      }
    },
  };

  if (validatedUrl.protocol === "https:" && net.isIP(expectedHost) === 0) {
    reqOptions.servername = expectedHost;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeRes = null;

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (resObj) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(resObj);
    };

    const onAbort = () => {
      const abortErr = makeAbortError(signal);
      if (activeRes) {
        activeRes.destroy(abortErr);
      }
      req.destroy(abortErr);
      fail(abortErr);
    };

    const req = transport.request(reqOptions, (res) => {
      activeRes = res;
      const statusCode = res.statusCode ?? 0;
      if (
        REDIRECT_STATUS_CODES.has(statusCode) ||
        (statusCode >= 300 && statusCode < 400 && res.headers.location !== undefined)
      ) {
        res.resume();
        const redirectErr = new TypeError(
          `SSRF guard blocked redirect response (HTTP ${statusCode}) for "${validatedUrl.origin}${validatedUrl.pathname}".`
        );
        redirectErr.code = "SSRF_REDIRECT_BLOCKED";
        fail(redirectErr);
        return;
      }

      const chunks = [];
      res.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      res.on("aborted", () => {
        fail(signal?.aborted ? makeAbortError(signal) : new Error("Response aborted unexpectedly."));
      });
      res.on("error", (err) => {
        fail(err);
      });
      res.on("end", () => {
        if (settled) return;
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) {
              responseHeaders.append(key, String(item));
            }
          } else if (value !== undefined) {
            responseHeaders.append(key, String(value));
          }
        }
        const noBody =
          statusCode === 204 || statusCode === 205 || statusCode === 304 || method === "HEAD";
        const bodyData = noBody ? null : Buffer.concat(chunks);
        try {
          succeed(
            new Response(bodyData, {
              status: statusCode,
              statusText: res.statusMessage || "",
              headers: responseHeaders,
            })
          );
        } catch (err) {
          fail(err);
        }
      });
    });

    req.on("error", (err) => {
      if (signal?.aborted) {
        fail(makeAbortError(signal));
        return;
      }
      fail(err);
    });

    if (signal) {
      if (signal.aborted) {
        req.destroy(makeAbortError(signal));
        fail(makeAbortError(signal));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (bodyBuf !== null) {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}

/**
 * SSRF-hardened fetch wrapper enforcing validateBaseUrl, DNS resolution validation with
 * socket-level IP pinning, and redirect: "error" on every request (G7).
 * @param {string | URL} url
 * @param {RequestInit} fetchOptions
 * @param {{ allowLoopback?: boolean, allowHttp?: boolean, allowPrivateNetwork?: boolean, fetchImpl?: typeof fetch, lookupImpl?: (host: string) => Promise<Array<{ address: string, family?: number }> | { address: string, family?: number } | string> }} ssrfOptions
 * @returns {Promise<Response>}
 */
export async function safeFetch(url, fetchOptions = {}, ssrfOptions = {}) {
  const validation = validateBaseUrl(url, { ...ssrfOptions, throwOnError: false });
  if (!validation.ok) {
    const err = new Error(`SSRF guard blocked request: ${validation.reason}`);
    err.code = "SSRF_BLOCKED";
    throw err;
  }

  // Always fetch the exact URL object that passed validation (never a re-parsed raw string).
  const validatedUrl = validation.url;
  const hasCustomFetch =
    typeof ssrfOptions.fetchImpl === "function" && ssrfOptions.fetchImpl !== globalThis.fetch;

  if (hasCustomFetch) {
    if (typeof ssrfOptions.lookupImpl === "function") {
      await resolveAndValidateAddresses(validatedUrl, ssrfOptions);
    }
    return ssrfOptions.fetchImpl(validatedUrl.toString(), {
      ...fetchOptions,
      redirect: "error",
    });
  }

  const pinnedEntries = await resolveAndValidateAddresses(validatedUrl, ssrfOptions);
  return pinnedNodeFetch(validatedUrl, fetchOptions, pinnedEntries);
}
