/**
 * Bounded async request queue with abort-in-queue support (G9) and hardware-safe fanout concurrency.
 */

function createAbortError(message = "Request cancelled") {
  const err = new Error(message);
  err.name = "AbortError";
  err.aborted = true;
  return err;
}

export function createRequestQueue({ maxConcurrency = 2, maxQueueSize = 32 } = {}) {
  const concurrencyLimit = Math.max(1, Math.floor(Number(maxConcurrency) || 1));
  const queueLimit = Math.max(1, Math.floor(Number(maxQueueSize) || 32));

  let active = 0;
  const queue = [];

  function pump() {
    while (active < concurrencyLimit && queue.length > 0) {
      const entry = queue.shift();
      if (!entry || entry.cancelled) continue;

      if (entry.signal) {
        entry.signal.removeEventListener("abort", entry.onAbort);
        if (entry.signal.aborted) {
          entry.reject(createAbortError("Cancelled while queued"));
          continue;
        }
      }

      active += 1;
      Promise.resolve()
        .then(entry.fn)
        .then(entry.resolve, entry.reject)
        .finally(() => {
          active = Math.max(0, active - 1);
          pump();
        });
    }
  }

  function enqueue(fn, { signal = null } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError("Cancelled before dispatch"));
        return;
      }

      if (active >= concurrencyLimit && queue.length >= queueLimit) {
        const err = new Error(
          `Request queue full (active=${active}, queued=${queue.length}, limit=${queueLimit}).`
        );
        err.code = "QUEUE_FULL";
        reject(err);
        return;
      }

      const entry = {
        fn,
        resolve,
        reject,
        signal,
        cancelled: false,
        onAbort: null,
      };

      if (signal) {
        entry.onAbort = () => {
          if (entry.cancelled) return;
          entry.cancelled = true;
          const idx = queue.indexOf(entry);
          if (idx !== -1) {
            queue.splice(idx, 1);
          }
          reject(createAbortError("Cancelled while queued"));
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }

      queue.push(entry);
      pump();
    });
  }

  function stats() {
    return {
      active,
      queued: queue.length,
      maxConcurrency: concurrencyLimit,
      maxQueueSize: queueLimit,
    };
  }

  return {
    enqueue,
    stats,
  };
}

/**
 * Computes hardware-safe fanout concurrency:
 * - Single local GPU (or CPU-only local): strictly 1 (serialized to prevent VRAM OOM/thrashing)
 * - Multi-GPU local: bounded by GPU count
 * - Cloud: parallel up to min(requested, 8)
 */
export function computeSafeFanoutConcurrency({
  requestedConcurrency = 4,
  locality = "local",
  hardware = null,
} = {}) {
  const requested = Math.max(1, Math.min(32, Math.floor(Number(requestedConcurrency) || 4)));

  if (locality === "cloud") {
    return Math.min(requested, 8);
  }

  const rawGpuCount = hardware?.gpu_count ?? hardware?.gpuCount;
  const gpuCount =
    typeof rawGpuCount === "number"
      ? rawGpuCount
      : Array.isArray(hardware?.gpus)
        ? hardware.gpus.length
        : 0;

  if (gpuCount <= 1) {
    return 1;
  }

  return Math.min(requested, gpuCount);
}

/**
 * Executes an array of items through a bounded queue while preserving result order
 * and emitting per-item progress callbacks.
 */
export async function runBoundedFanout(
  items,
  workerFn,
  { concurrency = 1, maxQueueSize = 64, signal = null, onItemProgress = null } = {}
) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];

  const queue = createRequestQueue({
    maxConcurrency: concurrency,
    maxQueueSize: Math.max(maxQueueSize, list.length),
  });

  const results = new Array(list.length);
  let completed = 0;

  const jobs = list.map((item, index) =>
    queue
      .enqueue(() => workerFn(item, index), { signal })
      .then((value) => {
        results[index] = { ok: true, index, value };
      })
      .catch((err) => {
        results[index] = {
          ok: false,
          index,
          aborted: Boolean(err?.aborted || err?.name === "AbortError"),
          error: err instanceof Error ? err.message : String(err),
        };
      })
      .finally(() => {
        completed += 1;
        if (typeof onItemProgress === "function") {
          onItemProgress(completed, list.length, results[index]);
        }
      })
  );

  await Promise.all(jobs);
  return results;
}
