import fs from "node:fs";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deepFreeze(value) {
  if (!value || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
  } else {
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
  }
  return Object.freeze(value);
}

function deepClone(value) {
  if (Array.isArray(value)) {
    return value.map(deepClone);
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = deepClone(val);
    }
    return out;
  }
  return value;
}

export const DEFAULT_ROUTING_POLICY = deepFreeze({
  schema_version: "1.0",
  // Q1 2027 deprecations: Google removed gemini-4-argon (2026-12-15); OpenAI shuts down GPT-4o/4.1 on 2027-01-14;
  // Anthropic retires claude-opus-4-5-20251101 on 2027-01-22. Matching is exact and case-insensitive.
  // Already shut down: Claude Haiku 3.5 (2026-02-19), Claude Sonnet 4 (2026-06-15), Gemini 2.5 Flash and Pro (2026-12-01).
  deprecated_model_redirects: {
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
  },
  model_token_ceilings: {
    "claude-haiku-5-5": 100000,
  },
  local_runaway_token_ceilings: {
    "cascade-3": 16384,
    "nemotron-labs-cascade-3": 16384,
    "inkling-2": 16384,
  },
  max_concurrency_single_gpu: 1,
  preserve_warm_frontier_cache: true,
  gemini4_secondary_lens_cache_control: "OFF",
  gemini4_hydrogen_max_thinking_level: "MEDIUM",
  cascade_routing: {
    untrusted_zone_u_clamp: [0.0, 0.45],
    typescript_monorepo_bias: 0.35,
  },
});

/**
 * Loads an optional routing_policy.v1.json file and merges it over safe defaults.
 * Zero runtime dependencies (uses node:fs only).
 */
export function loadRoutingPolicy(policyPath = null) {
  const base = deepClone(DEFAULT_ROUTING_POLICY);
  if (!policyPath || typeof policyPath !== "string" || !fs.existsSync(policyPath)) {
    return base;
  }
  const parsed = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  const raw = isPlainObject(parsed) ? deepClone(parsed) : {};

  const rawCascade = isPlainObject(raw.cascade_routing) ? raw.cascade_routing : {};
  const mergedCascade = {
    ...base.cascade_routing,
    ...rawCascade,
  };

  return {
    ...base,
    ...raw,
    deprecated_model_redirects: {
      ...base.deprecated_model_redirects,
      ...(isPlainObject(raw.deprecated_model_redirects) ? raw.deprecated_model_redirects : {}),
    },
    model_token_ceilings: {
      ...base.model_token_ceilings,
      ...(isPlainObject(raw.model_token_ceilings) ? raw.model_token_ceilings : {}),
    },
    local_runaway_token_ceilings: {
      ...base.local_runaway_token_ceilings,
      ...(isPlainObject(raw.local_runaway_token_ceilings) ? raw.local_runaway_token_ceilings : {}),
    },
    cascade_routing: mergedCascade,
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

/**
 * Checks whether a model is disallowed by repo-level policy flags (no_qwen / disallow_model_families).
 */
export function isModelDisallowedByRepoPolicy(modelName, options = {}) {
  const { noQwen = false, disallowFamilies = [] } = isPlainObject(options) ? options : {};
  const raw = typeof modelName === "string" ? modelName.trim() : "";
  if (!raw) {
    return { disallowed: false, reason: null, code: null };
  }
  if (noQwen === true && /qwen|thinkingcap[-_ ]?qwen/i.test(raw)) {
    return {
      disallowed: true,
      reason: `Model "${raw}" disallowed by repo policy (no_qwen).`,
      code: "REPO_POLICY_MODEL_DISALLOWED",
    };
  }
  if (Array.isArray(disallowFamilies)) {
    const lower = raw.toLowerCase();
    for (const fam of disallowFamilies) {
      if (typeof fam !== "string") continue;
      const needle = fam.trim().toLowerCase();
      if (needle && lower.includes(needle)) {
        return {
          disallowed: true,
          reason: `Model "${raw}" disallowed by repo policy (family "${fam.trim()}").`,
          code: "REPO_POLICY_MODEL_DISALLOWED",
        };
      }
    }
  }
  return { disallowed: false, reason: null, code: null };
}

/**
 * Returns the local runaway output-token ceiling for a model (case-insensitive substring match), or null.
 */
export function getLocalRunawayTokenCeiling(modelName, policy = DEFAULT_ROUTING_POLICY) {
  const raw = typeof modelName === "string" ? modelName.trim().toLowerCase() : "";
  if (!raw) return null;
  const ceilings = policy?.local_runaway_token_ceilings || DEFAULT_ROUTING_POLICY.local_runaway_token_ceilings;
  if (!isPlainObject(ceilings)) return null;
  for (const [modelKey, maxTokens] of Object.entries(ceilings)) {
    const key = String(modelKey || "").trim().toLowerCase();
    const limit = Number(maxTokens);
    if (key && Number.isFinite(limit) && limit > 0 && raw.includes(key)) {
      const floored = Math.floor(limit);
      if (floored > 0) return floored;
    }
  }
  return null;
}
