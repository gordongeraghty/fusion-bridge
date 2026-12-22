import fs from "node:fs";

export const DEFAULT_ROUTING_POLICY = Object.freeze({
  schema_version: "1.0",
  deprecated_model_redirects: Object.freeze({
    "gemini-4-argon": "gemini-4-neon",
  }),
  model_token_ceilings: Object.freeze({
    "claude-haiku-5-5": 100_000,
  }),
  max_concurrency_single_gpu: 1,
  preserve_warm_frontier_cache: true,
  gemini4_secondary_lens_cache_control: "OFF",
  gemini4_hydrogen_max_thinking_level: "MEDIUM",
});

/**
 * Loads an optional routing_policy.v1.json file and merges it over safe defaults.
 * Zero runtime dependencies (uses node:fs only).
 */
export function loadRoutingPolicy(policyPath = null) {
  if (!policyPath || typeof policyPath !== "string" || !fs.existsSync(policyPath)) {
    return {
      ...DEFAULT_ROUTING_POLICY,
      deprecated_model_redirects: { ...DEFAULT_ROUTING_POLICY.deprecated_model_redirects },
      model_token_ceilings: { ...DEFAULT_ROUTING_POLICY.model_token_ceilings },
    };
  }
  const raw = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  return {
    ...DEFAULT_ROUTING_POLICY,
    ...(raw && typeof raw === "object" ? raw : {}),
    deprecated_model_redirects: {
      ...DEFAULT_ROUTING_POLICY.deprecated_model_redirects,
      ...(raw?.deprecated_model_redirects && typeof raw.deprecated_model_redirects === "object"
        ? raw.deprecated_model_redirects
        : {}),
    },
    model_token_ceilings: {
      ...DEFAULT_ROUTING_POLICY.model_token_ceilings,
      ...(raw?.model_token_ceilings && typeof raw.model_token_ceilings === "object"
        ? raw.model_token_ceilings
        : {}),
    },
  };
}

/**
 * Applies case-insensitive deprecated model redirects (e.g. gemini-4-argon -> gemini-4-neon).
 */
export function applyModelPolicyRedirects(modelName, policy = DEFAULT_ROUTING_POLICY) {
  const raw = typeof modelName === "string" ? modelName.trim() : "";
  if (!raw) return { model: raw, redirectedFrom: null };
  const redirects = policy?.deprecated_model_redirects || DEFAULT_ROUTING_POLICY.deprecated_model_redirects;
  const lower = raw.toLowerCase();
  for (const [from, to] of Object.entries(redirects)) {
    if (lower === from.toLowerCase() && typeof to === "string" && to.trim().length > 0) {
      return { model: to.trim(), redirectedFrom: raw };
    }
  }
  return { model: raw, redirectedFrom: null };
}

/**
 * Disqualifies models that exceed configured price-cliff token ceilings (e.g. claude-haiku-5-5 > 100K).
 */
export function isModelDisqualifiedByPolicy(
  modelName,
  payloadTokens = 0,
  policy = DEFAULT_ROUTING_POLICY
) {
  const raw = typeof modelName === "string" ? modelName.trim().toLowerCase() : "";
  if (!raw) return { disqualified: false, reason: null, code: null };
  const ceilings = policy?.model_token_ceilings || DEFAULT_ROUTING_POLICY.model_token_ceilings;
  const tokens = Math.max(0, Number(payloadTokens) || 0);
  for (const [modelKey, maxTokens] of Object.entries(ceilings)) {
    const limit = Number(maxTokens);
    if (Number.isFinite(limit) && limit > 0 && raw.includes(modelKey.toLowerCase()) && tokens > limit) {
      return {
        disqualified: true,
        reason: `Model "${modelName}" disqualified: payload (~${tokens} tokens) exceeds price-cliff ceiling (${limit} tokens).`,
        code: "MODEL_PRICE_CLIFF_DISQUALIFIED",
      };
    }
  }
  return { disqualified: false, reason: null, code: null };
}
