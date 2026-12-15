const DIFF_FILE_LINE_RE = /^diff --git\s+/gm;

/**
 * Pure, deterministic structural + ledger-telemetry difficulty grader.
 * Used ONLY when requestedTier === "auto" (never overrides explicit caller tier).
 * Never inspects untrusted diff/content body prose for keywords.
 */
export function gradeRequestDifficulty({
  toolName = "fusion_delegate",
  requestedTier = "auto",
  eligibleCandidates = [],
  payloadTokens = 0,
  content = "",
  filePathsCount = 0,
  accept = "",
  constraints = [],
  lenses = [],
  hasImages = false,
  ledger = null,
} = {}) {
  if (requestedTier !== "auto") {
    return {
      recommendedTier: requestedTier,
      routingReason: `explicit_tier:${requestedTier}`,
    };
  }

  const hasDeep = eligibleCandidates.some((c) => c.tier === "deep");
  if (!hasDeep) {
    return {
      recommendedTier: "fast",
      routingReason: "auto_fast_no_deep_candidate",
    };
  }

  const reasons = [];
  let score = 0;

  // 1. Multi-file diff count (line-anchored headers only, never body prose)
  const diffMatches = typeof content === "string" ? content.match(DIFF_FILE_LINE_RE) : null;
  const diffFileCount = diffMatches ? diffMatches.length : 0;
  if (diffFileCount >= 4 || filePathsCount >= 4) {
    score += 2;
    reasons.push(`multi_file(${Math.max(diffFileCount, filePathsCount)})`);
  }

  // 2. Strict contract complexity (constraints + acceptance criteria)
  const constraintCount = Array.isArray(constraints) ? constraints.length : 0;
  const hasAccept = typeof accept === "string" && accept.trim().length > 0;
  if (constraintCount >= 3 || (hasAccept && constraintCount >= 1)) {
    score += 1;
    reasons.push(`contract_constraints(${constraintCount})`);
  }

  // 3. Multi-lens critique
  const lensCount = Array.isArray(lenses) ? lenses.length : 0;
  if (toolName === "fusion_critique" && lensCount >= 2) {
    score += 2;
    reasons.push(`multi_lens(${lensCount})`);
  }

  // 4. Token-to-fast-window ratio (>= 50% of fast safe window)
  const fastCandidates = eligibleCandidates.filter((c) => c.tier === "fast");
  if (fastCandidates.length > 0 && payloadTokens > 0) {
    const maxFastSafe = Math.max(
      ...fastCandidates.map((c) => Math.floor((Number(c.context_window) || 8192) * 0.75))
    );
    if (maxFastSafe > 0 && payloadTokens >= Math.floor(maxFastSafe * 0.5)) {
      score += 1;
      reasons.push(`high_token_ratio(${payloadTokens}/${maxFastSafe})`);
    }
  }

  // 5. Multimodal attachment presence when fast tier lacks vision
  if (hasImages && !fastCandidates.some((c) => Array.isArray(c.modalities) && c.modalities.includes("image"))) {
    score += 2;
    reasons.push("deep_vision_required");
  }

  // 6. Rolling in-memory ledger reliability telemetry (only after >= 5 samples)
  if (ledger && typeof ledger.getModelReliability === "function" && fastCandidates.length > 0) {
    const primaryFast = fastCandidates[0];
    const rel = ledger.getModelReliability(toolName, primaryFast.backend_id, primaryFast.model);
    if (rel && rel.total >= 5 && rel.issueRate >= 0.4) {
      score += 2;
      reasons.push(`fast_telemetry_issue_rate(${rel.issueRate})`);
    }
  }

  if (score >= 2) {
    return {
      recommendedTier: "deep",
      routingReason: `auto_deep:${reasons.join("+")}`,
    };
  }

  return {
    recommendedTier: "fast",
    routingReason: reasons.length > 0 ? `auto_fast:${reasons.join("+")}` : "auto_fast_default",
  };
}
