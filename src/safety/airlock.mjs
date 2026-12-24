import { DEFAULT_CONFIG } from "../contracts/config_schema.mjs";
import { isOfflineMode } from "./offline.mjs";
import { isLoopbackUrl, validateBaseUrl } from "./ssrf.mjs";

// Only these privacy modes permit non-loopback egress; anything else (including typos) fails closed.
const EGRESS_PRIVACY_MODES = new Set(["hybrid", "cloud"]);
// Only these confidentiality tiers permit non-loopback egress; anything else fails closed.
const EGRESS_CONFIDENTIALITY_TIERS = new Set(["public", "internal"]);

function normalizeModeToken(value) {
  if (typeof value !== "string") {
    return "";
  }
  return value.trim().toLowerCase().replace(/-/g, "_");
}

/**
 * Deterministically evaluates Layer-1 privacy, secret-egress, adapter, and budget airlock rules (G12).
 * Blocks non-loopback/cloud egress when privacy_mode or confidentialityTier is local_only/confidential,
 * when secretDetected triggers block_cloud_on_secret, or when paid spend violates opt-in / max_cost_usd.
 *
 * @param {{
 *   targetUrl?: string,
 *   locality?: "local" | "cloud" | "adapter",
 *   costTier?: "free" | "low" | "frontier",
 *   estimatedCostUsd?: number,
 *   confidentialityTier?: "public" | "internal" | "confidential" | "local_only" | "local-only",
 *   secretDetected?: boolean,
 *   publicOnly?: boolean,
 *   hasImages?: boolean,
 *   config?: object
 * }} params
 * @returns {{ allowed: boolean, reason: string | null, code: string | null }}
 */
function isOpenRouterUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return false;
  }
  try {
    const host = new URL(rawUrl.trim()).hostname.toLowerCase();
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

export function evaluateAirlock({
  targetUrl,
  locality,
  costTier = "free",
  estimatedCostUsd = 0,
  confidentialityTier = "internal",
  secretDetected = false,
  publicOnly = false,
  dataRetention = null,
  enforceZdr = false,
  hasImages = false,
  config,
  env = process.env,
} = {}) {
  const cfg = config ?? DEFAULT_CONFIG;
  const privacyMode = normalizeModeToken(cfg.privacy_mode ?? DEFAULT_CONFIG.privacy_mode);
  const confTier = normalizeModeToken(confidentialityTier || "internal");
  const blockCloudOnSecret = cfg.block_cloud_on_secret !== false;
  const cloudSpendOptIn = Boolean(cfg.cloud_spend_opt_in);
  const maxCostUsd =
    typeof cfg.max_cost_usd === "number" && Number.isFinite(cfg.max_cost_usd)
      ? cfg.max_cost_usd
      : DEFAULT_CONFIG.max_cost_usd;

  const hasUrl = typeof targetUrl === "string" && targetUrl.trim().length > 0;
  const urlIsLoopback = hasUrl ? isLoopbackUrl(targetUrl) : false;

  if (!locality && !hasUrl) {
    return {
      allowed: false,
      reason: "Airlock requires either a targetUrl or an explicit locality.",
      code: "INVALID_TARGET",
    };
  }

  const effectiveLocality = locality || (urlIsLoopback ? "local" : "cloud");
  const isExternalEgress = effectiveLocality !== "local" || (hasUrl && !urlIsLoopback);

  // 1. Privacy Airlock: offline / local_only / confidential workloads never leave loopback
  if (isExternalEgress) {
    if (isOfflineMode({ config: cfg, env })) {
      return {
        allowed: false,
        reason: "External egress blocked because offline mode (FUSION_OFFLINE=1) is active.",
        code: "OFFLINE_AIRLOCK_BLOCKED",
      };
    }
    if (!EGRESS_PRIVACY_MODES.has(privacyMode)) {
      return {
        allowed: false,
        reason: `External egress blocked by privacy_mode="${cfg.privacy_mode ?? "local-only"}".`,
        code: "PRIVACY_AIRLOCK_BLOCKED",
      };
    }
    if (!EGRESS_CONFIDENTIALITY_TIERS.has(confTier)) {
      return {
        allowed: false,
        reason: `External egress blocked by confidentialityTier="${confidentialityTier}".`,
        code: "PRIVACY_AIRLOCK_BLOCKED",
      };
    }
    if (Boolean(publicOnly) && confTier !== "public") {
      return {
        allowed: false,
        reason: `External egress to public_only backend requires confidentialityTier="public" (got "${confidentialityTier}").`,
        code: "PRIVACY_AIRLOCK_BLOCKED",
      };
    }
    const normalizedRetention =
      typeof dataRetention === "string" ? dataRetention.trim().toLowerCase() : "";
    if (normalizedRetention === "trains_or_logs" && confTier !== "public") {
      return {
        allowed: false,
        reason: `External egress to backend with data_retention="trains_or_logs" requires confidentialityTier="public" (got "${confidentialityTier}").`,
        code: "PRIVACY_AIRLOCK_BLOCKED",
      };
    }
    if (hasUrl && isOpenRouterUrl(targetUrl) && normalizedRetention === "zdr" && !enforceZdr) {
      return {
        allowed: false,
        reason:
          'External egress to OpenRouter with data_retention="zdr" requires enforce_zdr=true so ZDR is enforced on the wire.',
        code: "PRIVACY_AIRLOCK_BLOCKED",
      };
    }
  }

  // 2. Secret-Detection & Uninspected Image Egress Block (G12)
  if (isExternalEgress && Boolean(secretDetected) && blockCloudOnSecret) {
    return {
      allowed: false,
      reason:
        "External egress blocked because sensitive content or secrets were detected (block_cloud_on_secret=true).",
      code: "SECRET_EGRESS_BLOCKED",
    };
  }
  if (
    isExternalEgress &&
    Boolean(hasImages) &&
    blockCloudOnSecret &&
    confTier !== "public" &&
    cfg.allow_cloud_images !== true
  ) {
    return {
      allowed: false,
      reason:
        "External image egress blocked because images cannot be regex-scanned for secrets unless confidentiality=\"public\" or allow_cloud_images=true.",
      code: "IMAGE_EGRESS_BLOCKED",
    };
  }

  // 3. External Adapter Gate
  if (effectiveLocality === "adapter" && cfg.allow_adapters === false) {
    return {
      allowed: false,
      reason: "Compute adapter dispatch blocked because allow_adapters is false.",
      code: "ADAPTERS_DISABLED",
    };
  }

  // 4. Paid Spend Opt-In & Hard Budget Cap
  const numericCost = Number(estimatedCostUsd);
  if (!Number.isFinite(numericCost) || numericCost < 0) {
    return {
      allowed: false,
      reason: `Invalid estimatedCostUsd: "${estimatedCostUsd}".`,
      code: "INVALID_COST_ESTIMATE",
    };
  }

  const normalizedCostTier = typeof costTier === "string" ? costTier.trim().toLowerCase() : "free";
  const isPaidRequest = normalizedCostTier !== "free" || numericCost > 0;

  if (isPaidRequest && !cloudSpendOptIn) {
    return {
      allowed: false,
      reason: "Paid spend is blocked until cloud_spend_opt_in is explicitly enabled.",
      code: "CLOUD_SPEND_OPT_IN_REQUIRED",
    };
  }

  if (numericCost > maxCostUsd || (normalizedCostTier !== "free" && maxCostUsd <= 0)) {
    return {
      allowed: false,
      reason: `Estimated cost ($${numericCost.toFixed(4)}, tier="${normalizedCostTier}") exceeds max_cost_usd ($${maxCostUsd.toFixed(4)}).`,
      code: "BUDGET_CAP_EXCEEDED",
    };
  }

  // 5. SSRF & Protocol Verification on targetUrl when provided
  if (hasUrl) {
    const urlCheck = validateBaseUrl(targetUrl, {
      allowLoopback: !isExternalEgress || urlIsLoopback,
    });
    if (!urlCheck.ok) {
      return {
        allowed: false,
        reason: urlCheck.reason ?? "Invalid target URL.",
        code: "SSRF_BLOCKED",
      };
    }
  }

  return {
    allowed: true,
    reason: null,
    code: null,
  };
}
