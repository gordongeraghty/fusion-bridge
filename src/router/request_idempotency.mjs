import crypto from "node:crypto";

export const MAX_IDEMPOTENCY_ENTRIES = 1000;
export const DEFAULT_IDEMPOTENCY_TTL_MS = 15 * 60 * 1000;
export const CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function canonicalizeValue(value) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) {
      continue;
    }
    sorted[key] = canonicalizeValue(value[key]);
  }
  return sorted;
}

/**
 * Produces a deterministic JSON string with sorted object keys for hashing.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  return JSON.stringify(canonicalizeValue(value));
}

/**
 * Computes a SHA-256 hash over { toolName, args } with client_request_id stripped.
 * @param {string} toolName
 * @param {object} [args]
 * @returns {string}
 */
export function computePayloadHash(toolName, args = {}) {
  const cleanArgs = {};
  if (args && typeof args === "object" && !Array.isArray(args)) {
    for (const [key, val] of Object.entries(args)) {
      if (key === "client_request_id" || val === undefined) {
        continue;
      }
      cleanArgs[key] = val;
    }
  }
  const digest = canonicalJson({ toolName: String(toolName ?? ""), args: cleanArgs });
  return crypto.createHash("sha256").update(digest, "utf8").digest("hex");
}

const isBlank = (value) => typeof value === "string" && value.trim() === "";

/**
 * Whether an answer may be given again for the same id. A failed, empty or unreadable one may not: the
 * problem can be gone by the next try.
 */
export function isReusableResult(result) {
  if (!result || typeof result !== "object") {
    return Boolean(result);
  }
  if (result.ok === false || result.isError === true || result.parse_failed === true || Number(result.failed) > 0 || isBlank(result.output)) {
    return false;
  }
  return !Array.isArray(result.items) || result.items.every((item) => item?.ok !== false && item?.parse_failed !== true && !isBlank(item?.output));
}

function tagReplayResult(value, replayTag) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return { ...value, idempotent_replay: replayTag };
  }
  return value;
}

function makeAbortError(reason, { clientRequestCancelled = false } = {}) {
  const err = reason instanceof Error ? reason : new Error(String(reason || "Request cancelled."));
  err.name = "AbortError";
  err.aborted = true;
  if (clientRequestCancelled) {
    err.clientRequestCancelled = true;
  }
  return err;
}

function sweepExpiredSettled(entries, ttlMs, nowMs) {
  for (const [key, entry] of entries.entries()) {
    if (entry.status === "settled" && nowMs - entry.settledAtMs > ttlMs) {
      entries.delete(key);
    }
  }
}

function evictOldestSettled(entries, maxEntries) {
  if (entries.size < maxEntries) {
    return;
  }
  for (const [key, entry] of entries.entries()) {
    if (entries.size < maxEntries) {
      break;
    }
    if (entry.status === "settled") {
      entries.delete(key);
    }
  }
}

/**
 * Creates a bounded idempotency store with in-flight coalescing, settled TTL replay,
 * mismatch rejection, waiter-isolated cancellation, and a synchronous cancel lane.
 * @param {{ maxEntries?: number, ttlMs?: number, nowFn?: () => number }} [options]
 */
export function createRequestIdempotencyStore(options = {}) {
  const maxEntries = options.maxEntries ?? MAX_IDEMPOTENCY_ENTRIES;
  const ttlMs = options.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : Date.now;
  const entries = new Map();

  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError("maxEntries must be a positive integer.");
  }
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs < 0) {
    throw new RangeError("ttlMs must be a finite non-negative number.");
  }

  function awaitEntryForWaiter(entry, callerSignal) {
    if (!callerSignal) {
      entry.activeWaiters += 1;
      return entry.promise.finally(() => {
        entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
      });
    }
    if (callerSignal.aborted) {
      return Promise.reject(makeAbortError(callerSignal.reason));
    }

    entry.activeWaiters += 1;
    return new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        callerSignal.removeEventListener("abort", onWaiterAbort);
        entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
      };
      const onWaiterAbort = () => {
        if (done) return;
        done = true;
        const abortErr = makeAbortError(callerSignal.reason);
        cleanup();
        if (
          entry.activeWaiters === 0 &&
          entry.status === "in_flight" &&
          !entry.cancelling &&
          !entry.controller.signal.aborted
        ) {
          entry.cancelling = true;
          entry.controller.abort(abortErr);
        }
        reject(abortErr);
      };
      callerSignal.addEventListener("abort", onWaiterAbort, { once: true });
      entry.promise.then(
        (val) => {
          if (done) return;
          done = true;
          cleanup();
          resolve(val);
        },
        (err) => {
          if (done) return;
          done = true;
          cleanup();
          reject(err);
        }
      );
    });
  }

  async function run({ clientRequestId, toolName, args = {}, contentHash = "", executeFn, callerSignal = null }) {
    if (typeof clientRequestId !== "string" || !CLIENT_REQUEST_ID_RE.test(clientRequestId)) {
      throw new TypeError("clientRequestId must match ^[A-Za-z0-9._:-]{1,128}$.");
    }
    if (typeof executeFn !== "function") {
      throw new TypeError("executeFn must be a function.");
    }

    const payloadHash = computePayloadHash(toolName, args);

    while (true) {
      sweepExpiredSettled(entries, ttlMs, nowFn());
      const existing = entries.get(clientRequestId);

      if (existing) {
        if (existing.cancelling) {
          await existing.promise.catch(() => {});
          continue;
        }
        if (existing.status === "settled" && existing.payloadHash === payloadHash && existing.contentHash !== contentHash) {
          // A named file has changed since, so the old answer is out of date.
          entries.delete(clientRequestId);
          continue;
        }
        if (existing.payloadHash !== payloadHash || existing.contentHash !== contentHash) {
          return {
            status: "mismatch",
            isError: true,
            error_code: "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH",
          };
        }
        if (existing.status === "in_flight") {
          const sharedResult = await awaitEntryForWaiter(existing, callerSignal);
          return {
            status: "coalesced_in_flight",
            result: tagReplayResult(sharedResult, "coalesced_in_flight"),
          };
        }
        entries.delete(clientRequestId);
        entries.set(clientRequestId, existing);
        return {
          status: "cached_settled",
          result: tagReplayResult(existing.result, "cached_settled"),
        };
      }

      if (callerSignal?.aborted) {
        throw makeAbortError(callerSignal.reason);
      }

      evictOldestSettled(entries, maxEntries);

      if (entries.size >= maxEntries) {
        const err = new Error(`Idempotency store is full (${maxEntries} active in-flight entries).`);
        err.code = "IDEMPOTENCY_STORE_FULL";
        throw err;
      }

      const controller = new AbortController();
      const entry = {
        payloadHash,
        contentHash,
        status: "in_flight",
        cancelling: false,
        activeWaiters: 0,
        controller,
        promise: null,
        result: undefined,
        settledAtMs: null,
        startedAtMs: nowFn(),
      };

      entries.set(clientRequestId, entry);
      const promise = Promise.resolve()
        .then(() => {
          if (controller.signal.aborted) {
            throw makeAbortError(controller.signal.reason, {
              clientRequestCancelled: Boolean(controller.signal.reason?.clientRequestCancelled),
            });
          }
          return executeFn(controller.signal);
        })
        .then(
          (res) => {
            if (controller.signal.aborted) {
              throw makeAbortError(controller.signal.reason, {
                clientRequestCancelled: Boolean(controller.signal.reason?.clientRequestCancelled),
              });
            }
            entry.status = "settled";
            entry.result = res;
            entry.settledAtMs = nowFn();
            if (entries.get(clientRequestId) === entry) {
              entries.delete(clientRequestId);
              if (isReusableResult(res)) entries.set(clientRequestId, entry);
            }
            return res;
          },
          (err) => {
            if (entries.get(clientRequestId) === entry) {
              entries.delete(clientRequestId);
            }
            if (controller.signal.aborted && controller.signal.reason?.clientRequestCancelled === true) {
              if (err && typeof err === "object" && Object.isExtensible(err)) {
                err.clientRequestCancelled = true;
              } else {
                throw makeAbortError(controller.signal.reason, { clientRequestCancelled: true });
              }
            }
            throw err;
          }
        )
        .finally(() => {
          if (entry.status !== "settled" && entries.get(clientRequestId) === entry) {
            entries.delete(clientRequestId);
          }
        });

      entry.promise = promise;
      const result = await awaitEntryForWaiter(entry, callerSignal);
      return { status: "executed", result };
    }
  }

  function cancelRequest(clientRequestId, reason = "Cancelled by client") {
    const entry = entries.get(clientRequestId);
    if (!entry || entry.status !== "in_flight") {
      return false;
    }
    entry.cancelling = true;
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(makeAbortError(reason, { clientRequestCancelled: true }));
    }
    return true;
  }

  function cancelAll(reason = "Server shutting down") {
    let count = 0;
    for (const entry of entries.values()) {
      if (entry.status === "in_flight") {
        entry.cancelling = true;
        if (!entry.controller.signal.aborted) {
          entry.controller.abort(makeAbortError(reason, { clientRequestCancelled: true }));
        }
        count += 1;
      }
    }
    return count;
  }

  return {
    run,
    cancelRequest,
    cancelAll,
    getEntry: (clientRequestId) => entries.get(clientRequestId) ?? null,
    size: () => entries.size,
    clear: () => entries.clear(),
  };
}
