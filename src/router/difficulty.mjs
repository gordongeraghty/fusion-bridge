import { DEFAULT_ROUTING_POLICY } from "./routing_policy.mjs";

const DIFF_FILE_LINE_RE = /^diff --git\s+/gm;
// Only spaces and tabs in front. \s also takes line breaks, so every blank line starts a match that runs
// over all the others, which takes minutes on a text of blank lines.
const JS_STACK_FRAME_RE = /^[ \t]*at[ \t]+\S+[ \t]+\(/gm;
const PY_STACK_FRAME_RE = /^[ \t]*File ".+", line \d+/gm;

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
  filePaths = [],
  untrustedPromptCues = 0,
  routingPolicy = null,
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
  let rel = null;
  if (ledger && typeof ledger.getModelReliability === "function" && fastCandidates.length > 0) {
    const primaryFast = fastCandidates[0];
    rel = ledger.getModelReliability(toolName, primaryFast.backend_id, primaryFast.model);
    if (rel && rel.total >= 5 && rel.issueRate >= 0.4) {
      score += 2;
      reasons.push(`fast_telemetry_issue_rate(${rel.issueRate})`);
    }
  }

  // Zone-T uses trusted caller filePaths and ledger reliability only; untrusted content cues stay clamped in Zone-U.
  const editedPathSet = new Set();
  if (Array.isArray(filePaths)) {
    for (const fp of filePaths) {
      if (typeof fp === "string" && fp.trim()) editedPathSet.add(fp.trim());
    }
  }
  const editedPaths = [...editedPathSet];

  const parentDirs = new Set();
  for (const p of editedPaths) {
    const normalized = p.replace(/\\/g, "/");
    const slashIdx = normalized.lastIndexOf("/");
    parentDirs.add(slashIdx === -1 ? "." : normalized.slice(0, slashIdx) || "/");
  }
  const dirHunkScatter = parentDirs.size >= 2 ? parentDirs.size : 0;

  const trustedBoundaryTokens =
    constraintCount + (hasAccept ? 1 : 0) + (toolName === "fusion_critique" && lensCount >= 2 ? lensCount : 0);

  let forgedContentHits = 0;
  if (typeof content === "string" && content.length > 0) {
    if (diffFileCount > 0 && diffFileCount < 4) {
      forgedContentHits += diffFileCount;
    }
    const jsFrames = content.match(JS_STACK_FRAME_RE);
    const pyFrames = content.match(PY_STACK_FRAME_RE);
    forgedContentHits += (jsFrames ? jsFrames.length : 0) + (pyFrames ? pyFrames.length : 0);
  }
  const effectiveUntrustedCues = Math.max(0, Number(untrustedPromptCues) || 0) + forgedContentHits;

  const effectiveTrajectoryShift =
    rel && rel.total >= 5 && rel.issueRate >= 0.4 ? rel.issueRate * 2 : 0;

  const defaultCascade = DEFAULT_ROUTING_POLICY.cascade_routing;
  const policyCascade = routingPolicy?.cascade_routing;
  const cascadeCfg = {
    untrusted_zone_u_clamp: Array.isArray(policyCascade?.untrusted_zone_u_clamp)
      ? policyCascade.untrusted_zone_u_clamp
      : defaultCascade.untrusted_zone_u_clamp,
    typescript_monorepo_bias:
      policyCascade?.typescript_monorepo_bias ?? defaultCascade.typescript_monorepo_bias,
  };

  const typing = detectStaticTypingFromPaths(editedPaths);
  let typedBonus = 0;
  if (typing.staticTyped && typing.typedFileCount >= 2) {
    typedBonus = Number(cascadeCfg.typescript_monorepo_bias) || 0;
    reasons.push(`typed_monorepo(${typing.typedFileCount})`);
  }

  const zoneTU = scoreZoneTUEscalation({
    dirHunkScatter,
    trustedBoundaryTokens,
    trajectoryShift: effectiveTrajectoryShift,
    untrustedPromptCues: effectiveUntrustedCues,
    typedBonus,
    zoneUClamp: cascadeCfg.untrusted_zone_u_clamp,
  });

  const cascade = {
    zoneT: zoneTU.zoneT,
    zoneUClamped: zoneTU.zoneUClamped,
    logOdds: zoneTU.logOdds,
    staticTyped: typing.staticTyped,
    typedFileCount: typing.typedFileCount,
  };

  if (score >= 2 || zoneTU.escalate) {
    if (score < 2 && zoneTU.escalate && !reasons.includes("zone_tu")) {
      reasons.push("zone_tu");
    }
    return {
      recommendedTier: "deep",
      routingReason: `auto_deep:${reasons.join("+")}`,
      cascade,
    };
  }

  return {
    recommendedTier: "fast",
    routingReason: reasons.length > 0 ? `auto_fast:${reasons.join("+")}` : "auto_fast_default",
    cascade,
  };
}

const TS_EXT_RE = /\.(?:ts|tsx|mts|cts)$/i;
const JS_EXT_RE = /\.(?:js|jsx|mjs|cjs)$/i;

function readCheckJs(options) {
  if (options.checkJs === true || options.tsCheck === true) return true;
  let tsconfig = options.tsconfig;
  if (typeof tsconfig === "string") {
    try {
      tsconfig = JSON.parse(tsconfig);
    } catch {
      tsconfig = null;
    }
  }
  return Boolean(tsconfig && typeof tsconfig === "object" && tsconfig.compilerOptions?.checkJs === true);
}

/**
 * Detects the static-typing regime of an edit from the EDITED file paths, not from repo-level language labels
 * (Evil Martians Multi-SWE-bench audit: 57.35% of 823 JS/TS tasks edit the opposite typing regime).
 * `.ts/.tsx/.mts/.cts` files are typed. `.js/.jsx/.mjs/.cjs` files are typed only when `options.checkJs`,
 * `options.tsCheck`, or `options.tsconfig.compilerOptions.checkJs` is true (a `// @ts-check` signal).
 * Other extensions are ignored. Pure and deterministic; never reads file bodies.
 * @returns {{staticTyped: boolean, regime: "typed"|"untyped"|"mixed"|"unknown", typedFileCount: number,
 *   untypedFileCount: number, signals: string[]}}
 */
export function detectStaticTypingFromPaths(filePaths = [], options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const checkJs = readCheckJs(opts);
  const paths = Array.isArray(filePaths) ? filePaths : [];
  let tsFiles = 0;
  let jsFiles = 0;
  for (const p of paths) {
    if (typeof p !== "string") continue;
    const clean = p.trim().split(/[?#]/)[0];
    if (TS_EXT_RE.test(clean)) tsFiles += 1;
    else if (JS_EXT_RE.test(clean)) jsFiles += 1;
  }
  const typedFileCount = tsFiles + (checkJs ? jsFiles : 0);
  const untypedFileCount = checkJs ? 0 : jsFiles;
  const signals = [];
  if (tsFiles > 0) signals.push("ts_extension");
  if (checkJs && jsFiles > 0) signals.push("checkjs_js_files");
  if (untypedFileCount > 0) signals.push("untyped_js_extension");
  let regime = "unknown";
  if (typedFileCount > 0 && untypedFileCount > 0) regime = "mixed";
  else if (typedFileCount > 0) regime = "typed";
  else if (untypedFileCount > 0) regime = "untyped";
  return { staticTyped: typedFileCount > 0, regime, typedFileCount, untypedFileCount, signals };
}

/**
 * Trust-zone-separated additive log-odds escalation scorer (FB-02).
 * Clamps Zone U (untrusted prompt cues) to [0.0, 0.45] so prompt stuffing cannot force escalation.
 */
export function scoreZoneTUEscalation({
  dirHunkScatter = 0,
  nestingBranchDelta = 0,
  trustedBoundaryTokens = 0,
  stackTraceDepth = 0,
  trajectoryShift = 0,
  untrustedPromptCues = 0,
  typedBonus = 0,
  zoneUClamp = [0.0, 0.45],
  beta0 = -2.35,
  thresholdLogOdds = 0.0,
} = {}) {
  const rawMin = Array.isArray(zoneUClamp) ? Number(zoneUClamp[0]) : 0.0;
  const rawMax = Array.isArray(zoneUClamp) ? Number(zoneUClamp[1]) : 0.45;
  const clampMin = Number.isFinite(rawMin) ? Math.min(0.45, Math.max(0.0, rawMin)) : 0.0;
  const clampMax = Number.isFinite(rawMax) ? Math.min(0.45, Math.max(clampMin, rawMax)) : 0.45;
  const typedBonusVal = Math.max(0, Number(typedBonus) || 0);
  const zoneT =
    1.55 * Math.log1p(Math.max(0, Number(dirHunkScatter) || 0)) +
    1.30 * Math.log1p(Math.max(0, Number(nestingBranchDelta) || 0)) +
    1.40 * Math.log1p(Math.max(0, Number(trustedBoundaryTokens) || 0)) +
    1.20 * Math.log1p(Math.max(0, Number(stackTraceDepth) || 0)) +
    1.65 * Math.log1p(Math.max(0, Number(trajectoryShift) || 0));
  const zoneUClamped = Math.min(
    clampMax,
    Math.max(clampMin, 0.65 * Math.log1p(Math.max(0, Number(untrustedPromptCues) || 0)))
  );
  const logOdds = beta0 + zoneT + typedBonusVal + zoneUClamped;
  const probability = 1 / (1 + Math.exp(-logOdds));
  return {
    logOdds,
    probability,
    escalate: logOdds >= thresholdLogOdds,
    zoneT,
    zoneUClamped,
  };
}

/**
 * Non-latching Decayed Beta-UCB per-repo difficulty estimator (FB-02).
 * Eliminates Apple-Tasting censoring via idle decay and periodic probe-backs.
 */
export function createRepoDifficultyEstimator({
  alpha0 = 1.0,
  beta0 = 3.0,
  gammaObs = 0.90,
  gammaIdle = 0.988,
  windowCap = 16.0,
  probeBase = 5,
  probeMaxMult = 3,
  probeMaxRisk = 0.70,
  ucbZ = 1.28,
  escalateThreshold = 0.45,
} = {}) {
  const repos = new Map();

  function getEntry(repoKey) {
    let entry = repos.get(repoKey);
    if (!entry) {
      entry = { alpha: alpha0, beta: beta0, consecutiveSkips: 0, observations: 0 };
      repos.set(repoKey, entry);
    }
    return entry;
  }

  function stats(entry) {
    const total = entry.alpha + entry.beta;
    const mean = entry.alpha / total;
    const variance = (entry.alpha * entry.beta) / (total * total * (total + 1));
    const ucb = Math.min(1, mean + ucbZ * Math.sqrt(Math.max(0, variance)));
    return { mean, ucb };
  }

  return {
    shouldRouteDirect(repoKey) {
      const entry = getEntry(repoKey);
      const { mean, ucb } = stats(entry);
      if (ucb < escalateThreshold) {
        return { direct: false, probe: false, mean, ucb };
      }
      entry.consecutiveSkips += 1;
      entry.alpha = alpha0 + (entry.alpha - alpha0) * gammaIdle;
      entry.beta = beta0 + (entry.beta - beta0) * gammaIdle;
      const probeInterval = probeBase * Math.min(probeMaxMult, 1 + Math.floor((entry.consecutiveSkips - 1) / probeBase));
      const updated = stats(entry);
      if (updated.mean <= probeMaxRisk && entry.consecutiveSkips % probeInterval === 0) {
        return { direct: false, probe: true, mean: updated.mean, ucb: updated.ucb };
      }
      return { direct: true, probe: false, mean: updated.mean, ucb: updated.ucb };
    },
    recordObservation(repoKey, failed) {
      const entry = getEntry(repoKey);
      entry.alpha = entry.alpha * gammaObs + (failed ? 1 : 0);
      entry.beta = entry.beta * gammaObs + (failed ? 0 : 1);
      const total = entry.alpha + entry.beta;
      if (total > windowCap) {
        const scale = windowCap / total;
        entry.alpha *= scale;
        entry.beta *= scale;
      }
      entry.consecutiveSkips = 0;
      entry.observations += 1;
      return stats(entry);
    },
    getState(repoKey) {
      const entry = getEntry(repoKey);
      return { ...entry, ...stats(entry) };
    },
  };
}
