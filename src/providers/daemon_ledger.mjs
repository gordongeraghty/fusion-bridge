import fs from "node:fs";
import { writeFileAtomicWithBackup } from "../cli/atomic_write.mjs";
import { safeFetch } from "../safety/ssrf.mjs";

export const DAEMON_LEDGER_SCHEMA = "daemon-ledger.v1";

/**
 * Returns true only for exact IPv4 or IPv6 loopback literals.
 * @param {string} host
 * @returns {boolean}
 */
export function isLoopbackHost(host) {
  if (typeof host !== "string") {
    return false;
  }
  const normalized = host.trim();
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "[::1]";
}

/**
 * Checks whether a numeric process ID currently exists.
 * @param {number} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * Reads and validates the daemon ledger JSON file, returning an empty ledger on ENOENT or corruption.
 * @param {string} ledgerPath
 * @param {typeof fs} [fsImpl]
 * @returns {{ schema: string, entries: Record<string, object> }}
 */
export function readDaemonLedger(ledgerPath, fsImpl = fs) {
  const empty = { schema: DAEMON_LEDGER_SCHEMA, entries: {} };
  if (typeof ledgerPath !== "string" || ledgerPath.trim().length === 0) {
    return empty;
  }
  if (!fsImpl || typeof fsImpl.readFileSync !== "function") {
    return empty;
  }
  try {
    const raw = JSON.parse(fsImpl.readFileSync(ledgerPath, "utf8"));
    if (
      !raw ||
      typeof raw !== "object" ||
      raw.schema !== DAEMON_LEDGER_SCHEMA ||
      !raw.entries ||
      typeof raw.entries !== "object" ||
      Array.isArray(raw.entries)
    ) {
      return empty;
    }
    return { schema: DAEMON_LEDGER_SCHEMA, entries: { ...raw.entries } };
  } catch {
    return empty;
  }
}

/**
 * Atomically persists the daemon ledger after enforcing loopback-only host values.
 * @param {string} ledgerPath
 * @param {{ schema?: string, entries?: Record<string, object> }} ledger
 * @param {typeof fs} [fsImpl]
 * @returns {{ schema: string, entries: Record<string, object> }}
 */
export function writeDaemonLedger(ledgerPath, ledger, fsImpl = fs) {
  const rawEntries =
    ledger?.entries && typeof ledger.entries === "object" && !Array.isArray(ledger.entries)
      ? ledger.entries
      : {};
  const entries = {};
  for (const [portKey, entry] of Object.entries(rawEntries)) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    if (!isLoopbackHost(entry.host)) {
      throw new Error(`Refusing non-loopback daemon ledger host: "${String(entry.host)}"`);
    }
    const cleanHost = entry.host.trim() === "[::1]" ? "::1" : entry.host.trim();
    entries[String(portKey)] = {
      pid: Number(entry.pid),
      host: cleanHost,
      port: Number(entry.port ?? portKey),
      started_at_ms: Number(entry.started_at_ms ?? Date.now()),
      model_alias: String(entry.model_alias ?? "llama-server"),
    };
  }
  const normalized = { schema: DAEMON_LEDGER_SCHEMA, entries };
  writeFileAtomicWithBackup(ledgerPath, JSON.stringify(normalized, null, 2), {
    encoding: "utf8",
    fsImpl,
  });
  return normalized;
}

async function probeLoopbackEndpoint(
  host,
  port,
  endpointPath,
  fetchFn,
  timeoutMs = 1500,
  verifyBodyFn = null,
  { treat503AsLoading = false } = {}
) {
  if (!isLoopbackHost(host)) {
    return treat503AsLoading ? "unhealthy" : false;
  }
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return treat503AsLoading ? "unhealthy" : false;
  }
  const urlHost = host.trim() === "::1" || host.trim() === "[::1]" ? "[::1]" : "127.0.0.1";
  const url = `http://${urlHost}:${portNum}${endpointPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Daemon health probe timeout")), timeoutMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  try {
    const res = await fetchFn(url, { method: "GET", signal: controller.signal });
    if (treat503AsLoading && res?.status === 503) {
      return "loading";
    }
    if (!res?.ok) {
      return treat503AsLoading ? "unhealthy" : false;
    }
    if (res.status !== undefined && res.status !== 200) {
      return treat503AsLoading ? "unhealthy" : false;
    }
    if (verifyBodyFn && typeof res.json === "function") {
      try {
        const body = await res.json();
        const ok = Boolean(verifyBodyFn(body));
        return treat503AsLoading ? (ok ? "healthy" : "unhealthy") : ok;
      } catch {
        return treat503AsLoading ? "unhealthy" : false;
      }
    }
    return treat503AsLoading ? "healthy" : true;
  } catch {
    return treat503AsLoading ? "unhealthy" : false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reconciles a daemon ledger entry for port.
 * Alive iff isPidAlive(pid) is true AND loopback /health returns HTTP 200 within timeoutMs.
 * Dead or unhealthy/recycled PID entries are pruned atomically.
 * @param {{ ledgerPath: string, port: number | string, fetchFn?: Function, fsImpl?: typeof fs, pidAliveFn?: Function, timeoutMs?: number }} params
 */
export async function reconcileDaemonEntry({
  ledgerPath,
  port,
  fetchFn = safeFetch,
  fsImpl = fs,
  pidAliveFn = isPidAlive,
  timeoutMs = 1500,
}) {
  const portKey = String(port);
  const ledger = readDaemonLedger(ledgerPath, fsImpl);
  const entry = ledger.entries[portKey];
  if (!entry) {
    return { alive: false, pruned: false, entry: null };
  }

  if (!isLoopbackHost(entry.host)) {
    delete ledger.entries[portKey];
    try {
      writeDaemonLedger(ledgerPath, ledger, fsImpl);
    } catch {
      // Best-effort pruning.
    }
    return { alive: false, pruned: true, entry: null, reason: "non_loopback_host" };
  }

  if (!pidAliveFn(entry.pid)) {
    delete ledger.entries[portKey];
    try {
      writeDaemonLedger(ledgerPath, ledger, fsImpl);
    } catch {
      // Best-effort pruning.
    }
    return { alive: false, pruned: true, entry: null };
  }

  const healthStatus = await probeLoopbackEndpoint(
    entry.host,
    entry.port,
    "/health",
    fetchFn,
    timeoutMs,
    (body) => Boolean(body && typeof body === "object" && typeof body.status === "string"),
    { treat503AsLoading: true }
  );
  if (healthStatus === "loading") {
    return { alive: false, pruned: false, entry, reason: "loading" };
  }
  if (healthStatus !== "healthy") {
    delete ledger.entries[portKey];
    try {
      writeDaemonLedger(ledgerPath, ledger, fsImpl);
    } catch {
      // Best-effort pruning.
    }
    return { alive: false, pruned: true, entry: null, reason: "unhealthy_or_recycled_pid" };
  }
  return { alive: true, pruned: false, entry };
}

/**
 * PID-reuse guard: returns true only when loopback /health or /props confirms an active llama-server.
 * @param {{ host?: string, port: number | string, fetchFn?: Function, timeoutMs?: number }} params
 * @returns {Promise<boolean>}
 */
export async function canSafelyTerminateLedgerPid({
  host = "127.0.0.1",
  port,
  fetchFn = safeFetch,
  timeoutMs = 1500,
}) {
  if (!isLoopbackHost(host)) {
    return false;
  }
  const healthOk = await probeLoopbackEndpoint(
    host,
    port,
    "/health",
    fetchFn,
    timeoutMs,
    (body) => Boolean(body && typeof body === "object" && typeof body.status === "string")
  );
  if (healthOk) {
    return true;
  }
  return probeLoopbackEndpoint(
    host,
    port,
    "/props",
    fetchFn,
    timeoutMs,
    (body) =>
      Boolean(
        body &&
          typeof body === "object" &&
          ("default_generation_settings" in body ||
            "total_slots" in body ||
            "build_info" in body)
      )
  );
}

/**
 * Creates a daemon ledger handle bound to ledgerPath and injected I/O helpers.
 * @param {{ ledgerPath: string, fsImpl?: typeof fs, fetchFn?: Function, pidAliveFn?: Function }} options
 */
export function createDaemonLedger({
  ledgerPath,
  fsImpl = fs,
  fetchFn = safeFetch,
  pidAliveFn = isPidAlive,
}) {
  const read = () => readDaemonLedger(ledgerPath, fsImpl);
  const write = (ledger) => writeDaemonLedger(ledgerPath, ledger, fsImpl);

  const record = ({
    pid,
    host = "127.0.0.1",
    port,
    started_at_ms = Date.now(),
    model_alias = "llama-server",
  }) => {
    if (!isLoopbackHost(host)) {
      throw new Error(`Refusing non-loopback daemon ledger host: "${String(host)}"`);
    }
    const ledger = read();
    ledger.entries[String(port)] = {
      pid: Number(pid),
      host: host.trim() === "[::1]" ? "::1" : host.trim(),
      port: Number(port),
      started_at_ms: Number(started_at_ms),
      model_alias: String(model_alias || "llama-server"),
    };
    return write(ledger);
  };

  const remove = (port) => {
    const portKey = String(port);
    const ledger = read();
    if (!Object.hasOwn(ledger.entries, portKey)) {
      return false;
    }
    delete ledger.entries[portKey];
    write(ledger);
    return true;
  };

  const reconcile = (port, timeoutMs = 1500) =>
    reconcileDaemonEntry({ ledgerPath, port, fetchFn, fsImpl, pidAliveFn, timeoutMs });

  const canSafelyTerminate = ({ host = "127.0.0.1", port, timeoutMs = 1500 }) =>
    canSafelyTerminateLedgerPid({ host, port, fetchFn, timeoutMs });

  return { ledgerPath, read, write, record, remove, reconcile, canSafelyTerminate };
}
