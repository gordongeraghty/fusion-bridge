import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// A holder stops its own failed start before it releases, so the lock outlives the startup timeout by this much.
const EXPIRY_GRACE_MS = 30_000;
// A lock or recovery marker with no readable owner is a write in progress, unless it is this old.
const UNOWNED_FILE_MAX_AGE_MS = 10_000;
// Windows can briefly refuse to create a file that is still being deleted.
const MAX_REFUSED_CREATES = 5;
const RELEASE_ATTEMPTS = 5;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means that the process exists but belongs to another user.
    return err.code !== "ESRCH";
  }
}

function isOlderThan(fsImpl, filePath, ageMs) {
  try {
    return Date.now() - fsImpl.statSync(filePath).mtimeMs > ageMs;
  } catch {
    return false;
  }
}

function unlinkBestEffort(fsImpl, filePath) {
  try {
    fsImpl.unlinkSync(filePath);
  } catch {
    // Already removed, or the next attempt retries.
  }
}

function isStale(fsImpl, lockPath) {
  let owner = null;
  try {
    owner = JSON.parse(fsImpl.readFileSync(lockPath, "utf8"));
  } catch {
    // Missing, or not fully written.
  }
  if (!Number.isInteger(owner?.pid) || !Number.isFinite(owner?.expiresAt)) {
    return isOlderThan(fsImpl, lockPath, UNOWNED_FILE_MAX_AGE_MS);
  }
  return Date.now() > owner.expiresAt || !isProcessAlive(owner.pid);
}

/**
 * Removes a stale lock. The marker file lets one process at a time check and remove it. Without the marker,
 * a second process could delete the new lock that the first one had just taken.
 */
function removeStaleLock(fsImpl, lockPath) {
  if (!isStale(fsImpl, lockPath)) return;
  const markerPath = `${lockPath}.recover`;
  try {
    fsImpl.writeFileSync(markerPath, "", { flag: "wx", mode: 0o600 });
  } catch {
    if (isOlderThan(fsImpl, markerPath, UNOWNED_FILE_MAX_AGE_MS)) unlinkBestEffort(fsImpl, markerPath);
    return;
  }
  if (isStale(fsImpl, lockPath)) unlinkBestEffort(fsImpl, lockPath);
  unlinkBestEffort(fsImpl, markerPath);
}

async function releaseLock(fsImpl, lockPath, token) {
  for (let attempt = 0; attempt < RELEASE_ATTEMPTS; attempt += 1) {
    try {
      if (JSON.parse(fsImpl.readFileSync(lockPath, "utf8")).token === token) fsImpl.unlinkSync(lockPath);
      return;
    } catch (err) {
      if (err.code === "ENOENT") return;
      await sleep(50);
    }
  }
}

/**
 * Takes a lock file that is shared by every process using the same path.
 * Waits up to timeoutMs for another holder, and recovers a lock whose owner exited or overran.
 * @returns {Promise<{ status: "acquired" | "timeout" | "unavailable", release: () => Promise<void> }>}
 *   "unavailable" means that the lock file cannot be created at all, for example in a read-only folder.
 */
export async function acquireStartLock(
  lockPath,
  { timeoutMs, leaseTtlMs, pollIntervalMs = 350, signal = null, fsImpl = fs } = {}
) {
  const unavailable = { status: "unavailable", release: async () => {} };
  try {
    fsImpl.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch {
    return unavailable;
  }
  const token = crypto.randomUUID();
  const ttlMs =
    typeof leaseTtlMs === "number" && Number.isFinite(leaseTtlMs) && leaseTtlMs > 0
      ? leaseTtlMs
      : timeoutMs + EXPIRY_GRACE_MS;
  const deadline = Date.now() + timeoutMs;
  let refusedCreates = 0;
  while (!signal?.aborted) {
    try {
      const owner = { pid: process.pid, token, expiresAt: Date.now() + ttlMs };
      fsImpl.writeFileSync(lockPath, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
      return { status: "acquired", release: () => releaseLock(fsImpl, lockPath, token) };
    } catch (err) {
      if (err.code === "EEXIST") {
        refusedCreates = 0;
        removeStaleLock(fsImpl, lockPath);
      } else if (["EPERM", "EACCES", "EBUSY"].includes(err.code) && refusedCreates < MAX_REFUSED_CREATES) {
        refusedCreates += 1;
      } else {
        return unavailable;
      }
    }
    if (Date.now() >= deadline) break;
    await sleep(pollIntervalMs);
  }
  return { status: "timeout", release: async () => {} };
}
