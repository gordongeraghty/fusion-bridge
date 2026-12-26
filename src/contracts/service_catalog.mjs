import {
  DEFAULT_CONFIG,
  finalizePartialEnvConfig,
  mapFusionEnvToPartialConfig,
  validateConfig,
} from "./config_schema.mjs";

function deepFreeze(obj) {
  if (obj === null || typeof obj !== "object" || Object.isFrozen(obj)) {
    return obj;
  }
  Object.freeze(obj);
  for (const value of Object.values(obj)) {
    deepFreeze(value);
  }
  return obj;
}

export const ROUTING_ROLES = Object.freeze(["fast", "deep", "critique", "fallback"]);

/**
 * Composable, zero-dependency Service Bricks registry.
 * Stores metadata and api_key_env references only (zero plaintext secrets).
 */
export const SERVICE_BRICKS = deepFreeze([
  {
    id: "llama-server",
    label: "llama.cpp Router (local)",
    kind: "local",
    locality: "local",
    backend: "llama-server",
    base_url: "http://127.0.0.1:8080/v1",
    cost_tier: "free",
    public_only: false,
    billing_isolation: "airgapped",
    num_ctx: 65536,
    default_models: { fast: "gemma4-26b", deep: "qwen3.8-27b" },
  },
  {
    id: "ollama",
    label: "Ollama (local)",
    kind: "local",
    locality: "local",
    backend: "ollama",
    base_url: "http://127.0.0.1:11434/v1",
    cost_tier: "free",
    public_only: false,
    billing_isolation: "airgapped",
    num_ctx: 32768,
    default_models: { fast: "", deep: "" },
  },
  {
    id: "lm-studio",
    label: "LM Studio (local)",
    kind: "local",
    locality: "local",
    backend: "lm-studio",
    base_url: "http://127.0.0.1:1234/v1",
    cost_tier: "free",
    public_only: false,
    billing_isolation: "airgapped",
    num_ctx: 32768,
    default_models: { fast: "", deep: "" },
  },
  {
    id: "vllm",
    label: "vLLM (local)",
    kind: "local",
    locality: "local",
    backend: "vllm",
    base_url: "http://127.0.0.1:8000/v1",
    cost_tier: "free",
    public_only: false,
    billing_isolation: "airgapped",
    num_ctx: 32768,
    default_models: { fast: "", deep: "" },
  },
  {
    id: "magnitude",
    label: "Magnitude Local Inference (opt-in)",
    kind: "local",
    locality: "local",
    backend: "magnitude",
    base_url: "http://127.0.0.1:10100/inference/v1",
    health_url: "http://127.0.0.1:10100/health",
    cost_tier: "free",
    public_only: false,
    billing_isolation: "airgapped",
    enabled: false,
    num_ctx: 30000,
    max_input_tokens: 30000,
    default_models: { fast: "", deep: "" },
  },
  {
    id: "openrouter-free",
    provider_key: "openrouter",
    label: "OpenRouter Free (public only)",
    kind: "cloud",
    locality: "cloud",
    base_url: "https://openrouter.ai/api/v1",
    api_key_env: "OPENROUTER_API_KEY",
    model: "openrouter/free",
    frontier_model: "",
    cost_tier: "free",
    frontier_cost_tier: "free",
    public_only: true,
    billing_isolation: "free_logged",
  },
  {
    id: "groq-free",
    provider_key: "groq",
    label: "Groq Free (public only)",
    kind: "cloud",
    locality: "cloud",
    base_url: "https://api.groq.com/openai/v1",
    api_key_env: "GROQ_API_KEY",
    model: "openai/gpt-oss-20b",
    frontier_model: "openai/gpt-oss-120b",
    cost_tier: "free",
    frontier_cost_tier: "free",
    public_only: true,
    billing_isolation: "free_logged",
  },
  {
    id: "nvidia-nim",
    provider_key: "nvidia",
    label: "NVIDIA NIM Free (public only)",
    kind: "cloud",
    locality: "cloud",
    base_url: "https://integrate.api.nvidia.com/v1",
    api_key_env: "NVIDIA_API_KEY",
    model: "qwen/qwen4-35b-a3b",
    frontier_model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    cost_tier: "free",
    frontier_cost_tier: "free",
    public_only: true,
    billing_isolation: "free_logged",
  },
  {
    id: "openai",
    provider_key: "openai",
    label: "OpenAI API (paid commercial)",
    kind: "cloud",
    locality: "cloud",
    base_url: "https://api.openai.com/v1",
    api_key_env: "OPENAI_API_KEY",
    model: DEFAULT_CONFIG.cloud_providers.openai.model,
    frontier_model: DEFAULT_CONFIG.cloud_providers.openai.frontier_model,
    cost_tier: "low",
    frontier_cost_tier: "frontier",
    public_only: false,
    billing_isolation: "commercial_zdr",
  },
  {
    id: "anthropic",
    provider_key: "anthropic",
    label: "Anthropic API (paid commercial)",
    kind: "cloud",
    locality: "cloud",
    base_url: "https://api.anthropic.com/v1",
    api_key_env: "ANTHROPIC_API_KEY",
    model: DEFAULT_CONFIG.cloud_providers.anthropic.model,
    frontier_model: DEFAULT_CONFIG.cloud_providers.anthropic.frontier_model,
    cost_tier: "low",
    frontier_cost_tier: "frontier",
    public_only: false,
    billing_isolation: "commercial_zdr",
  },
  {
    id: "gemini",
    provider_key: "gemini",
    label: "Gemini API (paid commercial)",
    kind: "cloud",
    locality: "cloud",
    base_url: "https://generativelanguage.googleapis.com/v1beta",
    api_key_env: "GEMINI_API_KEY",
    model: DEFAULT_CONFIG.cloud_providers.gemini.model,
    frontier_model: DEFAULT_CONFIG.cloud_providers.gemini.frontier_model,
    cost_tier: "low",
    frontier_cost_tier: "frontier",
    public_only: false,
    billing_isolation: "commercial_zdr",
  },
]);

const BRICK_BY_ID = new Map(SERVICE_BRICKS.map((b) => [b.id, b]));

export function listServiceBricks() {
  return SERVICE_BRICKS;
}

export function getServiceBrick(id) {
  if (typeof id !== "string") return null;
  return BRICK_BY_ID.get(id.trim().toLowerCase()) || null;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasEnvKey(env, envKey) {
  if (!envKey || !env) return false;
  const val = env[envKey];
  return typeof val === "string" && val.trim().length > 0;
}

/**
 * Pure read-only status projection of all Service Bricks against config, probed endpoints, and env presence.
 * Never returns secret values.
 */
export function resolveEnabledServices(
  config = DEFAULT_CONFIG,
  { endpoints = [], env = process.env } = {}
) {
  const localBackends = Array.isArray(config?.local_backends) ? config.local_backends : [];
  const cloudProviders = isPlainObject(config?.cloud_providers) ? config.cloud_providers : {};
  const epById = new Map();
  for (const ep of Array.isArray(endpoints) ? endpoints : []) {
    if (ep?.id) epById.set(ep.id, ep);
  }

  return SERVICE_BRICKS.map((brick) => {
    if (brick.kind === "local") {
      const cfgEntry = localBackends.find((b) => b && b.id === brick.id) || null;
      const probed = epById.get(brick.id) || null;
      const enabled = cfgEntry ? cfgEntry.enabled !== false : false;
      const reachable = Boolean(probed?.reachable);
      const models = Array.isArray(probed?.model_ids)
        ? probed.model_ids
        : [cfgEntry?.fast_model, cfgEntry?.deep_model].filter(Boolean);
      return {
        id: brick.id,
        label: brick.label,
        kind: brick.kind,
        locality: brick.locality,
        cost_tier: brick.cost_tier,
        public_only: brick.public_only,
        billing_isolation: brick.billing_isolation,
        enabled,
        key_present: true,
        reachable,
        ready: enabled && reachable,
        base_url: cfgEntry?.base_url || brick.base_url,
        api_key_env: null,
        models,
      };
    }

    const providerKey = brick.provider_key || brick.id;
    const cfgEntry = cloudProviders[providerKey] || null;
    const enabled = Boolean(cfgEntry?.enabled);
    const keyPresent = hasEnvKey(env, cfgEntry?.api_key_env || brick.api_key_env);
    const models = [cfgEntry?.model || brick.model, cfgEntry?.frontier_model || brick.frontier_model].filter(
      Boolean
    );
    const paidModel = brick.cost_tier === "free" && cfgEntry ? findPaidModel(cfgEntry) : null;
    const effectiveCostTier = paidModel
      ? paidTierOf(cfgEntry) || "low"
      : cfgEntry?.cost_tier || brick.cost_tier;
    const effectivePublicOnly =
      brick.cost_tier === "free" && !paidModel
        ? true
        : cfgEntry?.public_only !== undefined
          ? Boolean(cfgEntry.public_only)
          : brick.public_only;
    const label = paidModel
      ? `${providerKey} (paid model configured)`
      : brick.label;
    const billingIsolation = paidModel ? "paid_configured" : brick.billing_isolation;

    return {
      id: brick.id,
      label,
      kind: brick.kind,
      locality: brick.locality,
      cost_tier: effectiveCostTier,
      public_only: effectivePublicOnly,
      billing_isolation: billingIsolation,
      ...(paidModel ? { paid_model: paidModel } : {}),
      enabled,
      key_present: keyPresent,
      reachable: enabled && keyPresent,
      ready: enabled && keyPresent && config?.privacy_mode !== "local-only",
      base_url: cfgEntry?.base_url || brick.base_url,
      api_key_env: cfgEntry?.api_key_env || brick.api_key_env,
      models,
    };
  });
}

function tierOf(value, fallback) {
  return typeof value === "string" ? value.trim().toLowerCase() : fallback;
}

function paidTierOf(entry) {
  const tier = tierOf(entry.cost_tier, "low");
  if (entry.model && tier !== "free") return tier;
  const frontierTier = tierOf(entry.frontier_cost_tier, tier === "free" ? "free" : "frontier");
  if (entry.frontier_model && frontierTier !== "free") return frontierTier;
  return null;
}

function hasEnabledPaidCloudProvider(cloudProviders) {
  if (!isPlainObject(cloudProviders)) return false;
  for (const entry of Object.values(cloudProviders)) {
    if (!entry || entry.enabled !== true) continue;
    if (findPaidModel(entry)) {
      return true;
    }
  }
  return false;
}

function hasEnabledPaidAdapter(config) {
  if (!config?.allow_adapters) return false;
  const adapters = Array.isArray(config.adapters) ? config.adapters : [];
  return adapters.some((adapter) => {
    if (!adapter || adapter.enabled === false) return false;
    return tierOf(adapter.capabilities?.cost_tier, "free") !== "free";
  });
}

function hasActivePaidSpendSource(validatedConfig, env) {
  if (hasEnabledPaidCloudProvider(validatedConfig.cloud_providers)) return true;
  if (hasEnabledPaidAdapter(validatedConfig)) return true;
  if (!env || typeof env !== "object") return false;
  const envPartial = mapFusionEnvToPartialConfig(env);
  if (Object.keys(envPartial).length === 0) return false;
  if (envPartial.cloud_spend_opt_in === true) return true;
  const merged = validateConfig(finalizePartialEnvConfig(envPartial, validatedConfig));
  return (
    hasEnabledPaidCloudProvider(merged.config.cloud_providers) ||
    hasEnabledPaidAdapter(merged.config)
  );
}

/** Returns the entry's first model that is not on the free tier, using validateConfig's tier defaults. */
function findPaidModel(entry) {
  const tier = tierOf(entry.cost_tier, "low");
  if (entry.model && tier !== "free") return entry.model;
  const frontierTier = tierOf(entry.frontier_cost_tier, tier === "free" ? "free" : "frontier");
  if (entry.frontier_model && frontierTier !== "free") return entry.frontier_model;
  return null;
}

/**
 * Deterministically enables or disables one or more Service Bricks while enforcing
 * billing-tier isolation, public_only free-tier airlocks, and $0.00 default spend locks.
 */
export function applyServiceBrickToggle(
  rawConfig = DEFAULT_CONFIG,
  serviceIds = [],
  { enable = true, allowCloud = false, optInSpend = false, maxCostUsd, env = {} } = {}
) {
  const ids = Array.isArray(serviceIds)
    ? serviceIds.map((s) => String(s ?? "").trim().toLowerCase()).filter(Boolean)
    : [];

  if (ids.length === 0) {
    return {
      ok: false,
      errors: ["At least one service brick id is required."],
      warnings: [],
      changed: [],
      config: null,
    };
  }

  const unknown = ids.filter((id) => !BRICK_BY_ID.has(id));
  if (unknown.length > 0) {
    return {
      ok: false,
      errors: [
        `Unknown service brick(s): ${unknown.join(", ")}. Available: ${SERVICE_BRICKS.map((b) => b.id).join(", ")}.`,
      ],
      warnings: [],
      changed: [],
      config: null,
    };
  }

  const next = structuredClone(isPlainObject(rawConfig) ? rawConfig : DEFAULT_CONFIG);
  if (!Array.isArray(next.local_backends)) {
    next.local_backends = structuredClone(DEFAULT_CONFIG.local_backends);
  }
  if (!isPlainObject(next.cloud_providers)) {
    next.cloud_providers = structuredClone(DEFAULT_CONFIG.cloud_providers);
  }

  const warnings = [];
  const changed = [];
  let enabledAnyCloud = false;
  let enabledAnyPaidCloud = false;

  for (const id of new Set(ids)) {
    const brick = BRICK_BY_ID.get(id);
    if (brick.kind === "local") {
      const idx = next.local_backends.findIndex((b) => b && b.id === brick.id);
      if (idx !== -1) {
        next.local_backends[idx] = {
          ...next.local_backends[idx],
          enabled: Boolean(enable),
        };
      } else {
        next.local_backends.push({
          id: brick.id,
          backend: brick.backend,
          base_url: brick.base_url,
          enabled: Boolean(enable),
          auto_manage: brick.backend === "magnitude",
          idle_stop_ms: 900000,
          num_ctx: brick.num_ctx,
          ...(brick.backend === "llama-server"
            ? { llama_server_exe: "llama-server", llama_models_preset: "", llama_models_max: 1 }
            : {}),
          fast_model: brick.default_models.fast,
          deep_model: brick.default_models.deep,
        });
      }
      changed.push({ id: brick.id, enabled: Boolean(enable), kind: "local" });
      continue;
    }

    const providerKey = brick.provider_key || brick.id;
    const prev = isPlainObject(next.cloud_providers[providerKey])
      ? next.cloud_providers[providerKey]
      : {};
    const isFree = brick.cost_tier === "free";

    if (!enable) {
      if (Object.keys(prev).length > 0) {
        next.cloud_providers[providerKey] = { ...prev, enabled: false };
      }
      changed.push({ id: brick.id, enabled: false, kind: "cloud" });
      continue;
    }

    const paidModel = isFree ? findPaidModel(prev) : null;
    if (paidModel) {
      return {
        ok: false,
        errors: [
          `cloud_providers.${providerKey} has a model that is not marked free (${paidModel}), so ${brick.id} cannot be enabled over it. To use that model, set enabled to true in config.json. If it costs nothing, set cost_tier and frontier_cost_tier to "free". To use ${brick.id} instead, remove the entry.`,
        ],
        warnings,
        changed: [],
        config: null,
      };
    }

    const prevTier = tierOf(prev.cost_tier, "low");
    const prevFrontierTier = tierOf(
      prev.frontier_cost_tier,
      prevTier === "free" ? "free" : "frontier"
    );
    if (!isFree && !prev.model && prevTier === "free") {
      warnings.push(
        `cloud_providers.${providerKey} was marked free but named no model, so it now uses ${brick.model}, which is paid. To use a free model, set model and cost_tier in config.json.`
      );
    }
    const prevRetention =
      typeof prev.data_retention === "string" ? prev.data_retention.trim().toLowerCase() : "";
    const preserveFreePublicOnly =
      !isFree &&
      prevTier === "free" &&
      prev.public_only === undefined &&
      prevRetention !== "zdr" &&
      prevRetention !== "no_training";

    next.cloud_providers[providerKey] = {
      // Start from the user's entry, then apply the service's own rules.
      ...prev,
      enabled: true,
      base_url: prev.base_url || brick.base_url,
      // validateConfig fills in a paid service's default models, and never marks them free.
      model: prev.model || (isFree ? brick.model : undefined),
      frontier_model:
        isFree && prev.frontier_model === undefined
          ? brick.frontier_model
          : !isFree && !prev.frontier_model && prevFrontierTier === "free"
            ? undefined
            : prev.frontier_model,
      api_key_env: prev.api_key_env || brick.api_key_env,
      cost_tier: isFree
        ? "free"
        : !prev.model && prevTier === "free"
          ? brick.cost_tier
          : prev.cost_tier || brick.cost_tier,
      frontier_cost_tier: isFree
        ? "free"
        : !prev.frontier_model && prevFrontierTier === "free"
          ? brick.frontier_cost_tier
          : prev.frontier_cost_tier || (prevTier === "free" ? "free" : brick.frontier_cost_tier),
      // Free cloud bricks are always locked to public_only: true to prevent commercial/internal leakage.
      // For the others, validateConfig works it out from data_retention and cost_tier if it is not set.
      ...(isFree || preserveFreePublicOnly ? { public_only: true } : {}),
    };

    enabledAnyCloud = true;
    if (!isFree) {
      enabledAnyPaidCloud = true;
    }
    changed.push({ id: brick.id, enabled: true, kind: "cloud" });
  }

  // Resolve preset defaults before evaluating privacy and spend warnings/locks.
  const preCheck = validateConfig(next);
  const effectivePrivacyMode = preCheck.config.privacy_mode || "local-only";
  const effectiveSpendOptIn = Boolean(preCheck.config.cloud_spend_opt_in);
  const effectiveMaxCostUsd =
    typeof preCheck.config.max_cost_usd === "number" && Number.isFinite(preCheck.config.max_cost_usd)
      ? preCheck.config.max_cost_usd
      : 0;

  // Enforce airlock & spend-cap invariants
  if (enabledAnyCloud && effectivePrivacyMode === "local-only") {
    if (allowCloud) {
      next.privacy_mode = "hybrid";
    } else {
      warnings.push(
        'privacy_mode remains "local-only"; pass --allow-cloud (or set privacy_mode: "hybrid") before cloud bricks can egress.'
      );
    }
  }

  const paidEnabled = hasActivePaidSpendSource(preCheck.config, env);
  if (enable && enabledAnyPaidCloud) {
    if (optInSpend) {
      next.cloud_spend_opt_in = true;
      next.max_cost_usd =
        typeof maxCostUsd === "number" && Number.isFinite(maxCostUsd) && maxCostUsd >= 0
          ? maxCostUsd
          : effectiveMaxCostUsd > 0
            ? effectiveMaxCostUsd
            : 0.5;
    } else if (!effectiveSpendOptIn) {
      warnings.push(
        "Paid cloud brick enabled without --opt-in-spend; cloud_spend_opt_in remains false and max_cost_usd remains $0.00."
      );
    } else if (effectiveMaxCostUsd <= 0) {
      warnings.push(
        "Paid cloud brick enabled without --opt-in-spend; cloud_spend_opt_in is true but max_cost_usd remains $0.00."
      );
    }
  } else if (!paidEnabled && !optInSpend) {
    // Only local or free-tier bricks are enabled: deterministically lock spend cap to $0.00.
    next.cloud_spend_opt_in = false;
    next.max_cost_usd = 0.0;
  }

  const validation = validateConfig(next);
  if (!validation.ok) {
    return {
      ok: false,
      errors: validation.errors,
      warnings,
      changed,
      config: null,
    };
  }

  return {
    ok: true,
    errors: [],
    warnings,
    changed,
    config: validation.config,
  };
}
