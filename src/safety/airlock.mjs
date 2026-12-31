import { DEFAULT_CONFIG } from "../contracts/config_schema.mjs";
import { isOfflineMode } from "./offline.mjs";
import { evaluateDispatchLattice, ROUTE_TIERS } from "./policy_lattice.mjs";
import { isLoopbackUrl, validateBaseUrl } from "./ssrf.mjs";

// Only these privacy modes permit non-loopback egress; anything else (including typos) fails closed.
const EGRESS_PRIVACY_MODES = new Set(["hybrid", "cloud"]);
// Only these confidentiality tiers permit non-loopback egress; anything else fails closed.
const EGRESS_CONFIDENTIALITY_TIERS = new Set(["public", "internal"]);
const BULKWRIGHT_REPO_RE = /(?:^|[\\/|])bulkwright(?:$|[\\/|])/i;
const COMMERCIAL_REPO_RE =
  /(?:^|[\\/|])(?:bulkwright|empire-amplify|private-repo-mg|book-store|ea-[a-z0-9-]+|meta-ads[a-z0-9-]*|google-ads[a-z0-9-]*)(?:$|[\\/|])/i;
const RESEARCH_NO_QWEN_REPO_RE = /research_projects/i;
const LATTICE_PRECHECK_DENIES = new Set([
  "DENY_MALFORMED_POLICY_LABEL",
  "DENY_BILLING_TIER_CONTAMINATION",
  "DENY_REPO_MODEL_POLICY_LOCK",
  "DENY_LETHAL_TRIFECTA_EGRESS",
]);

function policyRepoStrictness(repoName) {
  const s = String(repoName || "");
  if (BULKWRIGHT_REPO_RE.test(s)) return 3;
  if (COMMERCIAL_REPO_RE.test(s)) return 2;
  if (RESEARCH_NO_QWEN_REPO_RE.test(s)) return 1;
  return 0;
}

export function selectStrictestPolicyRepo(anchors = []) {
  const nonEmpty = anchors
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter(Boolean);
  let best = "";
  let bestRank = 0;
  let hasResearch = false;
  for (const anchor of nonEmpty) {
    if (RESEARCH_NO_QWEN_REPO_RE.test(anchor)) hasResearch = true;
    const rank = policyRepoStrictness(anchor);
    if (rank > bestRank) {
      bestRank = rank;
      best = anchor;
    }
  }
  if (!best) return "";
  if (hasResearch && !RESEARCH_NO_QWEN_REPO_RE.test(best)) {
    return `${best}|research_projects`;
  }
  return best;
}

export function isRestrictedPolicyRepo(repoName) {
  return policyRepoStrictness(repoName) > 0;
}

function normalizeLatticeConfidentiality(value) {
  if (typeof value !== "string") return value;
  const tok = normalizeModeToken(value);
  if (tok === "public") return "PUBLIC";
  if (tok === "private" || tok === "internal" || tok === "confidential" || tok === "local_only") {
    return "PRIVATE";
  }
  return value;
}

function normalizeModeToken(value) {
  if (typeof value !== "string") {
    return "";
  }
  return value.trim().toLowerCase().replace(/-/g, "_");
}

function isBulkwrightRepo(repoName) {
  return BULKWRIGHT_REPO_RE.test(String(repoName || ""));
}

/**
 * Shared derivation helper turning active config, candidate metadata, and request labels
 * into the typed input accepted by evaluateDispatchLattice / createInFlightLedger.
 */
export function deriveDispatchLatticeInput({
  config = DEFAULT_CONFIG,
  locality = "local",
  targetUrl = "",
  costTier = "free",
  estimatedCostUsd = 0,
  confidentialityTier = "internal",
  publicOnly = false,
  dataRetention = null,
  apiKeyEnv = "",
  repoName,
  modelId = "",
  dataClass,
  latticeConfidentiality,
  integrity,
  routeTier,
  gpuCount = 1,
  requestedConcurrency = 1,
  inFlightRequests = 0,
  reservedInFlightUsd = 0,
  maxBudgetUsd,
} = {}) {
  const resolvedRepo = String(repoName ?? config?.repo_name ?? "");
  const isBulkwright = isBulkwrightRepo(resolvedRepo);
  const isCommercialRepo = isBulkwright || COMMERCIAL_REPO_RE.test(resolvedRepo);
  const hasUrl = typeof targetUrl === "string" && targetUrl.trim().length > 0;
  const urlIsLoopback = hasUrl ? isLoopbackUrl(targetUrl) : false;
  const effectiveLocality = locality || (urlIsLoopback ? "local" : "cloud");
  const isExternalEgress = effectiveLocality !== "local" || (hasUrl && !urlIsLoopback);
  const confTier = normalizeModeToken(confidentialityTier || "internal");
  const normalizedCostTier = typeof costTier === "string" ? costTier.trim().toLowerCase() : "free";
  const normalizedRetention =
    typeof dataRetention === "string" ? dataRetention.trim().toLowerCase() : "";

  const isFreeOrLoggedBackend =
    normalizedCostTier === "free" ||
    normalizedRetention === "trains_or_logs" ||
    Boolean(publicOnly) ||
    /free/i.test(String(apiKeyEnv || ""));

  // Caller-supplied routeTier can never downgrade physical egress or mask a free/logged backend.
  let derivedRouteTier;
  if (!isExternalEgress) {
    derivedRouteTier =
      routeTier !== undefined && !ROUTE_TIERS.includes(routeTier) ? routeTier : "LOCAL_AIRGAP";
  } else if (isFreeOrLoggedBackend) {
    derivedRouteTier =
      routeTier !== undefined &&
      routeTier !== "LOCAL_AIRGAP" &&
      routeTier !== "PAID_ZERO_RETENTION"
        ? routeTier
        : "FREE_TRAINING_LOGGED";
  } else if (routeTier === "LOCAL_AIRGAP") {
    derivedRouteTier = "PAID_ZERO_RETENTION";
  } else {
    derivedRouteTier = routeTier !== undefined ? routeTier : "PAID_ZERO_RETENTION";
  }

  // Repo floors cannot be weakened by either config or caller-supplied labels.
  const cfgDataClass = config?.data_class;
  const baselineDataClass = isCommercialRepo
    ? "COMMERCIAL"
    : cfgDataClass !== undefined
      ? cfgDataClass
      : confTier === "public"
        ? "PUBLIC"
        : "PERSONAL";
  const derivedDataClass =
    dataClass === undefined
      ? baselineDataClass
      : baselineDataClass === "COMMERCIAL" && (dataClass === "PUBLIC" || dataClass === "PERSONAL")
        ? "COMMERCIAL"
        : dataClass;

  const cfgLatticeConf = normalizeLatticeConfidentiality(config?.confidentiality);
  const baselineConfidentiality = isBulkwright || confTier !== "public"
    ? "PRIVATE"
    : cfgLatticeConf !== undefined
      ? cfgLatticeConf
      : "PUBLIC";
  const normalizedCallerConf = normalizeLatticeConfidentiality(latticeConfidentiality);
  const derivedConfidentiality =
    normalizedCallerConf === undefined
      ? baselineConfidentiality
      : baselineConfidentiality === "PRIVATE" && normalizedCallerConf === "PUBLIC"
        ? "PRIVATE"
        : normalizedCallerConf;

  const cfgIntegrity = config?.integrity;
  const baselineIntegrity = isBulkwright
    ? "UNTRUSTED"
    : cfgIntegrity !== undefined
      ? cfgIntegrity
      : "TRUSTED";
  const derivedIntegrity =
    integrity === undefined
      ? baselineIntegrity
      : baselineIntegrity === "UNTRUSTED" && integrity === "TRUSTED"
        ? "UNTRUSTED"
        : integrity;

  const resolvedMaxBudget =
    maxBudgetUsd !== undefined
      ? maxBudgetUsd
      : typeof config?.max_cost_usd === "number" && Number.isFinite(config.max_cost_usd)
        ? config.max_cost_usd
        : DEFAULT_CONFIG.max_cost_usd;

  const numericCost = Number(estimatedCostUsd);
  const resolvedCallUsd =
    derivedRouteTier === "LOCAL_AIRGAP"
      ? 0
      : Number.isFinite(numericCost)
        ? numericCost
        : estimatedCostUsd;

  return {
    dataClass: derivedDataClass,
    confidentiality: derivedConfidentiality,
    integrity: derivedIntegrity,
    routeTier: derivedRouteTier,
    repoName: resolvedRepo,
    modelId: String(modelId || ""),
    gpuCount,
    requestedConcurrency,
    inFlightRequests,
    maxBudgetUsd: resolvedMaxBudget,
    reservedInFlightUsd,
    estimatedCallUsd: resolvedCallUsd,
  };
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
  repoName,
  modelId = "",
  apiKeyEnv = "",
  dataClass,
  latticeConfidentiality,
  integrity,
  routeTier,
  gpuCount = 1,
  requestedConcurrency = 1,
  inFlightRequests = 0,
  reservedInFlightUsd = 0,
  maxBudgetUsd,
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
  const latticeMaxBudgetUsd =
    maxBudgetUsd !== undefined ? maxBudgetUsd : maxCostUsd;

  const hasUrl = typeof targetUrl === "string" && targetUrl.trim().length > 0;
  const urlIsLoopback = hasUrl ? isLoopbackUrl(targetUrl) : false;

  if (!locality && !hasUrl) {
    return {
      allowed: false,
      reason: "Airlock requires either a targetUrl or an explicit locality.",
      code: "INVALID_TARGET",
    };
  }

  const numericCost = Number(estimatedCostUsd);
  if (!Number.isFinite(numericCost) || numericCost < 0) {
    return {
      allowed: false,
      reason: `Invalid estimatedCostUsd: "${estimatedCostUsd}".`,
      code: "INVALID_COST_ESTIMATE",
    };
  }

  const effectiveLocality = locality || (urlIsLoopback ? "local" : "cloud");
  const isExternalEgress = effectiveLocality !== "local" || (hasUrl && !urlIsLoopback);

  const latticeInput = deriveDispatchLatticeInput({
    config: cfg,
    locality: effectiveLocality,
    targetUrl,
    costTier,
    estimatedCostUsd: numericCost,
    confidentialityTier,
    publicOnly,
    dataRetention,
    apiKeyEnv,
    repoName,
    modelId,
    dataClass,
    latticeConfidentiality,
    integrity,
    routeTier,
    gpuCount,
    requestedConcurrency,
    inFlightRequests,
    reservedInFlightUsd,
    maxBudgetUsd: latticeMaxBudgetUsd,
  });

  const latticeDecision = evaluateDispatchLattice(latticeInput);
  if (!latticeDecision.allowed && latticeDecision.reason === "DENY_MALFORMED_POLICY_LABEL") {
    return {
      allowed: false,
      reason: `Blocked by policy lattice (${latticeDecision.reason}).`,
      code: latticeDecision.reason,
    };
  }

  // Bulkwright repos are strictly 127.0.0.1 LOCAL_AIRGAP with zero cloud egress.
  if (isBulkwrightRepo(latticeInput.repoName) && isExternalEgress) {
    const code =
      latticeInput.routeTier === "FREE_TRAINING_LOGGED"
        ? "DENY_BILLING_TIER_CONTAMINATION"
        : "DENY_LETHAL_TRIFECTA_EGRESS";
    return {
      allowed: false,
      reason:
        code === "DENY_BILLING_TIER_CONTAMINATION"
          ? "Bulkwright workspace blocked from FREE_TRAINING_LOGGED cloud tier; use 127.0.0.1 LOCAL_AIRGAP."
          : 'Bulkwright workspace is restricted to 127.0.0.1 LOCAL_AIRGAP ("local-only", zero cloud egress).',
      code,
    };
  }

  if (!latticeDecision.allowed && LATTICE_PRECHECK_DENIES.has(latticeDecision.reason)) {
    return {
      allowed: false,
      reason: `Blocked by policy lattice (${latticeDecision.reason}).`,
      code: latticeDecision.reason,
    };
  }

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
  const normalizedCostTier = typeof costTier === "string" ? costTier.trim().toLowerCase() : "free";
  const isPaidRequest = normalizedCostTier !== "free" || numericCost > 0;

  if (isPaidRequest && !cloudSpendOptIn) {
    return {
      allowed: false,
      reason: "Paid spend is blocked until cloud_spend_opt_in is explicitly enabled.",
      code: "CLOUD_SPEND_OPT_IN_REQUIRED",
    };
  }

  if (
    reservedInFlightUsd > 0 &&
    !latticeDecision.allowed &&
    latticeDecision.reason === "DENY_INFLIGHT_BUDGET_CAP_EXCEEDED"
  ) {
    return {
      allowed: false,
      reason: `In-flight budget cap exceeded (reserved $${Number(reservedInFlightUsd).toFixed(4)} + estimated $${numericCost.toFixed(4)} > max_cost_usd $${Number(latticeMaxBudgetUsd).toFixed(4)}).`,
      code: "DENY_INFLIGHT_BUDGET_CAP_EXCEEDED",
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
