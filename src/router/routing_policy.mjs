import fs from "node:fs";

export const DEFAULT_ROUTING_POLICY = Object.freeze({
  schema_version: "1.0",
  // Q1 2027 deprecations: Google removed gemini-4-argon (2026-12-15); OpenAI shuts down GPT-4o/4.1 on 2027-01-14;
  // Anthropic retires claude-opus-4-5-20251101 on 2027-01-22. Matching is exact and case-insensitive.
  // Already shut down: Claude Haiku 3.5 (2026-02-19), Claude Sonnet 4 (2026-06-15), Gemini 2.5 Flash and Pro (2026-12-01).
  deprecated_model_redirects: Object.freeze({
    "gemini-4-argon": "gemini-4-neon",
    "gpt-4o": "gpt-6-luna",
    "gpt-4o-mini": "gpt-6-luna",
    "gpt-4.1": "gpt-6-luna",
    "gpt-4.1-mini": "gpt-6-luna",
    "claude-opus-4-5": "claude-opus-5-5",
    "claude-opus-4-5-20251101": "claude-opus-5-5",
    "claude-3-5-haiku-latest": "claude-haiku-5-5",
    "claude-3-5-haiku-20241022": "claude-haiku-5-5",
    "claude-sonnet-4-20250514": "claude-sonnet-5-6",
    "gemini-2.5-flash": "gemini-3.5-flash-lite",
    "gemini-2.5-pro": "gemini-3.8-flash",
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
