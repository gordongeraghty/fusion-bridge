import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getConfigDir } from "../contracts/config_schema.mjs";
import { readPackageVersion } from "../contracts/version.mjs";
import { safeFetch } from "../safety/ssrf.mjs";

export const UPDATE_CACHE_FILENAME = "update-check.json";
export const DEFAULT_UPDATE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const UPDATE_FAILURE_BACKOFF_MS = 60 * 60 * 1000; // 1 hour
export const MAX_UPDATE_TIMEOUT_MS = 2000;
export const DEFAULT_UPDATE_TIMEOUT_MS = 1500;
export const DEFAULT_PACKAGE_NAME = "fusion-bridge";

function readDefaultPackageInfo() {
  const version = readPackageVersion();
  try {
    const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return {
      name:
        typeof parsed?.name === "string" && parsed.name.trim().length > 0
          ? parsed.name.trim()
          : DEFAULT_PACKAGE_NAME,
      version,
    };
  } catch {
    return { name: DEFAULT_PACKAGE_NAME, version };
  }
}

function normalizeToken(value) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase().replace(/_/g, "-");
}

function parseSemver(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^v/i, "");
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/**
 * Compares two semantic version strings.
 * Returns 1 if a > b, -1 if a < b, 0 if equal or unparseable.
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const maxLen = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai) ? Number(ai) : null;
    const bNum = /^\d+$/.test(bi) ? Number(bi) : null;
    if (aNum !== null && bNum !== null) {
      return aNum > bNum ? 1 : -1;
    }
    if (aNum !== null) return -1;
    if (bNum !== null) return 1;
    return ai > bi ? 1 : -1;
  }
  return 0;
}

/**
 * Determines whether remote update checks must be strictly suppressed.
 * Disabled in local-only air-gap mode, offline mode, or when FUSION_OFFLINE=1.
 *
 * @param {{ config?: object, env?: Record<string, string | undefined>, offline?: boolean }} options
 * @returns {{ disabled: boolean, reason: string | null }}
 */
export function isUpdateCheckDisabled({ config = {}, env = process.env, offline = false } = {}) {
  if (offline === true) {
    return { disabled: true, reason: "Update check disabled in offline mode." };
  }

  const envOffline = String(env?.FUSION_OFFLINE ?? "").trim().toLowerCase();
  if (envOffline === "1" || envOffline === "true" || envOffline === "yes") {
    return { disabled: true, reason: "Update check disabled by FUSION_OFFLINE." };
  }

  const envDisabled = String(env?.FUSION_DISABLE_UPDATE_CHECK ?? "").trim().toLowerCase();
  if (envDisabled === "1" || envDisabled === "true" || envDisabled === "yes") {
    return { disabled: true, reason: "Update check disabled by FUSION_DISABLE_UPDATE_CHECK." };
  }

  const privacyMode = normalizeToken(config?.privacy_mode);
  if (privacyMode === "local-only" || privacyMode === "confidential") {
    return {
      disabled: true,
      reason: `Update check strictly disabled in privacy_mode="${config.privacy_mode}".`,
    };
  }

  const activePreset = normalizeToken(config?.active_preset);
  if (activePreset === "local-only") {
    return {
      disabled: true,
      reason: `Update check strictly disabled for active_preset="${config.active_preset}".`,
    };
  }

  return { disabled: false, reason: null };
}

// Holds the last entry per cache file when it could not be saved, so a long-running
// server on a read-only filesystem still waits between checks.
const unsavedEntries = new Map();

function readUpdateCache(cachePath) {
  if (unsavedEntries.has(cachePath)) return unsavedEntries.get(cachePath);
  try {
    if (!fs.existsSync(cachePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeUpdateCache(cachePath, entry) {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, `${JSON.stringify(entry, null, 2)}\n`, "utf8");
    unsavedEntries.delete(cachePath);
  } catch {
    // Non-blocking: keep the entry in memory on read-only filesystems
    unsavedEntries.set(cachePath, entry);
  }
}

function isWithin(timestamp, now, windowMs) {
  return Number.isFinite(timestamp) && now - timestamp >= 0 && now - timestamp < windowMs;
}

function buildUpdateNotice(packageName, currentVersion, latestVersion, updateAvailable) {
  if (!updateAvailable || !latestVersion) {
    return null;
  }
  return `Update available: ${packageName} v${latestVersion} (current v${currentVersion}). Upgrade with "npm i -g ${packageName}@latest" or use "npx -y ${packageName}@latest".`;
}

/**
 * Performs a non-blocking, cached check against the npm registry.
 * A successful check is kept for 24 hours. A failed check is not retried for 1 hour.
 * Strictly disabled when privacy_mode/active_preset is "local-only", offline=true,
 * or env.FUSION_OFFLINE === "1".
 *
 * @param {{
 *   config?: object,
 *   currentVersion?: string,
 *   packageName?: string,
 *   env?: Record<string, string | undefined>,
 *   cacheDir?: string,
 *   offline?: boolean,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   ttlMs?: number,
 *   now?: number
 * }} [options]
 * @returns {Promise<{
 *   checked: boolean,
 *   skipped: boolean,
 *   cached: boolean,
 *   current_version: string,
 *   latest_version: string | null,
 *   update_available: boolean,
 *   notice: string | null,
 *   reason: string | null,
 *   checked_at: number | null
 * }>}
 */
export async function checkForUpdates(options = {}) {
  const pkgInfo = readDefaultPackageInfo();
  const config = options.config ?? {};
  const env = options.env ?? process.env;
  const offline = Boolean(options.offline);
  const packageName =
    typeof options.packageName === "string" && options.packageName.trim().length > 0
      ? options.packageName.trim()
      : pkgInfo.name;
  const currentVersion =
    typeof options.currentVersion === "string" && options.currentVersion.trim().length > 0
      ? options.currentVersion.trim()
      : pkgInfo.version;
  const now =
    typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const ttlMs =
    typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
      ? options.ttlMs
      : DEFAULT_UPDATE_TTL_MS;
  const requestedTimeout =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
      ? options.timeoutMs
      : DEFAULT_UPDATE_TIMEOUT_MS;
  const timeoutMs = Math.min(Math.max(50, Math.round(requestedTimeout)), MAX_UPDATE_TIMEOUT_MS);

  const disabledCheck = isUpdateCheckDisabled({ config, env, offline });
  if (disabledCheck.disabled) {
    return {
      checked: false,
      skipped: true,
      cached: false,
      current_version: currentVersion,
      latest_version: null,
      update_available: false,
      notice: null,
      reason: disabledCheck.reason,
      checked_at: null,
    };
  }

  const resolvedCacheDir =
    typeof options.cacheDir === "string" && options.cacheDir.trim().length > 0
      ? options.cacheDir.trim()
      : getConfigDir(env);
  const cachePath = path.join(resolvedCacheDir, UPDATE_CACHE_FILENAME);

  const cached = readUpdateCache(cachePath);
  if (cached?.package_name === packageName && isWithin(cached.checked_at, now, ttlMs)) {
    const latestVersion =
      typeof cached.latest_version === "string" && cached.latest_version.length > 0
        ? cached.latest_version
        : null;
    const updateAvailable = latestVersion ? compareSemver(latestVersion, currentVersion) > 0 : false;
    return {
      checked: true,
      skipped: false,
      cached: true,
      current_version: currentVersion,
      latest_version: latestVersion,
      update_available: updateAvailable,
      notice: buildUpdateNotice(packageName, currentVersion, latestVersion, updateAvailable),
      reason: null,
      checked_at: cached.checked_at,
    };
  }

  const notChecked = (reason, fromCache = false) => ({
    checked: false,
    skipped: false,
    cached: fromCache,
    current_version: currentVersion,
    latest_version: null,
    update_available: false,
    notice: null,
    reason,
    checked_at: null,
  });
  const recordFailure = (reason) => {
    // Keep a success that another session saved while this check was running
    const latest = readUpdateCache(cachePath);
    const savedSince =
      latest?.package_name === packageName && latest.checked_at > (cached?.checked_at ?? 0);
    if (!savedSince) {
      writeUpdateCache(cachePath, { package_name: packageName, failed_at: now });
    }
    return notChecked(reason);
  };

  if (
    cached?.package_name === packageName &&
    isWithin(cached.failed_at, now, UPDATE_FAILURE_BACKOFF_MS)
  ) {
    const retryAt = new Date(cached.failed_at + UPDATE_FAILURE_BACKOFF_MS).toISOString();
    return notChecked(`The last update check failed. Next try after ${retryAt}.`, true);
  }

  const encodedName = encodeURIComponent(packageName).replace(/^%40/, "@");
  const registryUrl = `https://registry.npmjs.org/${encodedName}/latest`;

  const controller = new AbortController();
  const timer = setTimeout(() => {
    const err = new Error(`Update check timed out after ${timeoutMs}ms`);
    err.name = "AbortError";
    controller.abort(err);
  }, timeoutMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }

  try {
    const response = await safeFetch(
      registryUrl,
      {
        method: "GET",
        headers: {
          accept: "application/vnd.npm.install-v1+json, application/json",
          "user-agent": `fusion-bridge/${currentVersion}`,
        },
        signal: controller.signal,
      },
      { fetchImpl: options.fetchImpl }
    );

    if (!response.ok) {
      return recordFailure(`Registry returned HTTP ${response.status}.`);
    }

    const payload = await response.json();
    const latestVersion =
      typeof payload?.version === "string" && payload.version.trim().length > 0
        ? payload.version.trim()
        : null;

    if (!latestVersion) {
      return recordFailure("Registry response did not include a valid version string.");
    }

    writeUpdateCache(cachePath, {
      package_name: packageName,
      latest_version: latestVersion,
      checked_at: now,
    });

    const updateAvailable = compareSemver(latestVersion, currentVersion) > 0;
    return {
      checked: true,
      skipped: false,
      cached: false,
      current_version: currentVersion,
      latest_version: latestVersion,
      update_available: updateAvailable,
      notice: buildUpdateNotice(packageName, currentVersion, latestVersion, updateAvailable),
      reason: null,
      checked_at: now,
    };
  } catch (err) {
    return recordFailure(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }
}

export default checkForUpdates;
