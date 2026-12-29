import crypto from "node:crypto";

export const DATA_CLASSES = Object.freeze(["PUBLIC", "PERSONAL", "COMMERCIAL"]);
export const CONFIDENTIALITY = Object.freeze(["PUBLIC", "PRIVATE"]);
export const INTEGRITY = Object.freeze(["TRUSTED", "UNTRUSTED"]);
export const ROUTE_TIERS = Object.freeze([
  "LOCAL_AIRGAP",
  "PAID_ZERO_RETENTION",
  "FREE_TRAINING_LOGGED",
]);

function isNonNegativeFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveFiniteInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isNonNegativeFiniteInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function canonicalSort(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalSort);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalSort(value[key]);
    }
    return out;
  }
  return value;
}

export function evaluateDispatchLattice({
  dataClass = "COMMERCIAL",
  confidentiality = "PRIVATE",
  integrity = "UNTRUSTED",
  routeTier = "LOCAL_AIRGAP",
  repoName = "",
  modelId = "",
  gpuCount = 1,
  requestedConcurrency = 1,
  inFlightRequests = 0,
  maxBudgetUsd = 0,
  reservedInFlightUsd = 0,
  estimatedCallUsd = 0,
} = {}) {
  if (
    !DATA_CLASSES.includes(dataClass) ||
    !CONFIDENTIALITY.includes(confidentiality) ||
    !INTEGRITY.includes(integrity) ||
    !ROUTE_TIERS.includes(routeTier) ||
    !isNonNegativeFinite(maxBudgetUsd) ||
    !isNonNegativeFinite(reservedInFlightUsd) ||
    !isNonNegativeFinite(estimatedCallUsd) ||
    !isNonNegativeFiniteInt(gpuCount) ||
    !isPositiveFiniteInt(requestedConcurrency) ||
    !isNonNegativeFiniteInt(inFlightRequests)
  ) {
    return { allowed: false, reason: "DENY_MALFORMED_POLICY_LABEL" };
  }

  // 1. Commercial repos must never touch training-logged free tiers (fail closed on 429/fallback).
  if (dataClass === "COMMERCIAL" && routeTier === "FREE_TRAINING_LOGGED") {
    return { allowed: false, reason: "DENY_BILLING_TIER_CONTAMINATION" };
  }

  // 2. research_projects no-Qwen local model lock.
  if (
    String(repoName || "").toLowerCase().includes("research_projects") &&
    String(modelId || "").toLowerCase().includes("qwen")
  ) {
    return { allowed: false, reason: "DENY_REPO_MODEL_POLICY_LOCK" };
  }

  // 3. FIDES Lethal-Trifecta guard: PRIVATE + UNTRUSTED cannot egress off loopback.
  if (
    confidentiality === "PRIVATE" &&
    integrity === "UNTRUSTED" &&
    routeTier !== "LOCAL_AIRGAP"
  ) {
    return { allowed: false, reason: "DENY_LETHAL_TRIFECTA_EGRESS" };
  }

  // 4. Paid tier requires positive budget cap; request-time (::request) check prevents parallel races.
  if (routeTier === "PAID_ZERO_RETENTION" && maxBudgetUsd <= 0) {
    return { allowed: false, reason: "DENY_INFLIGHT_BUDGET_CAP_EXCEEDED" };
  }
  if (routeTier !== "LOCAL_AIRGAP" && reservedInFlightUsd + estimatedCallUsd > maxBudgetUsd + 1e-9) {
    return { allowed: false, reason: "DENY_INFLIGHT_BUDGET_CAP_EXCEEDED" };
  }

  // 5. Single-GPU WDDM concurrency clamp.
  const effectiveConcurrency =
    routeTier === "LOCAL_AIRGAP" && gpuCount <= 1
      ? 1
      : Math.min(Math.max(1, requestedConcurrency), 8);

  if (routeTier === "LOCAL_AIRGAP" && gpuCount <= 1 && inFlightRequests >= 1) {
    return {
      allowed: true,
      queued: true,
      effectiveConcurrency: 1,
      reason: "SERIALIZE_SINGLE_GPU_QUEUE",
    };
  }

  return {
    allowed: true,
    queued: false,
    effectiveConcurrency,
    reason: "ALLOW",
  };
}

/**
 * Synchronous ::request-time reservation ledger so parallel calls cannot bypass caps.
 */
export function createInFlightLedger() {
  const reservations = new Map();
  let reservedUsd = 0;
  let inFlightLocal = 0;

  function reserve(requestId, params = {}) {
    if (!requestId || reservations.has(requestId)) {
      return { allowed: false, reason: "DENY_DUPLICATE_OR_MISSING_REQUEST_ID" };
    }
    const routeTier = params.routeTier ?? "LOCAL_AIRGAP";
    const estimatedCallUsd = params.estimatedCallUsd ?? 0;
    const decision = evaluateDispatchLattice({
      ...params,
      inFlightRequests: inFlightLocal,
      reservedInFlightUsd: reservedUsd,
    });
    if (!decision.allowed) {
      return decision;
    }
    const amount = routeTier === "LOCAL_AIRGAP" ? 0 : estimatedCallUsd;
    const isLocal = routeTier === "LOCAL_AIRGAP";
    reservations.set(requestId, { amount, isLocal });
    reservedUsd = Number((reservedUsd + amount).toFixed(9));
    if (isLocal) inFlightLocal += 1;
    return decision;
  }

  function release(requestId) {
    const rec = reservations.get(requestId);
    if (!rec) return false;
    reservations.delete(requestId);
    reservedUsd = Math.max(0, Number((reservedUsd - rec.amount).toFixed(9)));
    if (rec.isLocal) inFlightLocal = Math.max(0, inFlightLocal - 1);
    return true;
  }

  function snapshot() {
    return {
      inFlightTotal: reservations.size,
      inFlightLocal,
      reservedUsd,
    };
  }

  return { reserve, release, snapshot };
}

export function hashToolsManifest(toolsArray) {
  if (!Array.isArray(toolsArray)) {
    throw new TypeError("hashToolsManifest requires an array of tool definitions");
  }
  const normalized = toolsArray
    .map((t) =>
      canonicalSort({
        name: String(t.name ?? ""),
        title: t.title,
        description: t.description,
        annotations: t.annotations,
        inputSchema: t.inputSchema,
        outputSchema: t.outputSchema,
        _meta: t._meta,
      })
    )
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return crypto.createHash("sha256").update(JSON.stringify(normalized), "utf8").digest("hex");
}
