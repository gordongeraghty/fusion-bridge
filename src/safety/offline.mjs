/**
 * Single source of truth for FUSION_OFFLINE / offline air-gap detection.
 * When active, Layer-1 must block every non-loopback network call (routing, airlock,
 * discovery, adapters, update checks), not just diagnostics.
 *
 * @param {{ config?: object, env?: Record<string, string | undefined> }} [options]
 * @returns {boolean}
 */
export function isOfflineMode({ config, env = process.env } = {}) {
  if (config && config.offline === true) {
    return true;
  }
  const raw = String(env?.FUSION_OFFLINE ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}
