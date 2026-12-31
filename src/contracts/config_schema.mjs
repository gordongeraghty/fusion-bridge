import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isLlamaServerBackend } from "../providers/local_manager.mjs";
import { validateProjectRules } from "../safety/project_rules.mjs";
import { validateAdapterDefinition } from "./adapter_contract.mjs";

export const CONFIG_SCHEMA_VERSION = 1;

export const PRIVACY_MODES = Object.freeze(["local-only", "hybrid", "cloud"]);
export const COST_TIERS = Object.freeze(["free", "low", "frontier"]);
export const DATA_RETENTION_POLICIES = Object.freeze(["zdr", "no_training", "trains_or_logs"]);
export const ON_BATTERY_POLICIES = Object.freeze(["allow", "fast_only", "prefer_cloud", "block_local"]);
export const ROUTING_ROLES = Object.freeze(["fast", "deep", "critique", "fallback"]);
export const LLAMA_SPEC_TYPES = Object.freeze([
  "none",
  "draft-mtp",
  "ngram-mod",
  "draft-dflash",
  "draft-dflash2",
]);

const CONFIG_SKIPPED_FREE_SLOTS = Symbol.for("fusion-bridge.skipped_free_slots");

export function getConfigSkippedFreeSlots(config) {
  const list = config && typeof config === "object" ? config[CONFIG_SKIPPED_FREE_SLOTS] : null;
  return Array.isArray(list) ? list : [];
}

function attachSkippedFreeSlots(target, records) {
  if (!target || typeof target !== "object" || !Array.isArray(records) || records.length === 0) {
    return target;
  }
  Object.defineProperty(target, CONFIG_SKIPPED_FREE_SLOTS, {
    value: records.map((r) => ({ ...r })),
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return target;
}

function isOpenRouterBaseUrl(rawUrl) {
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

function deepClone(value) {
  return structuredClone(value);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export const STARTER_PRESETS = deepFreeze({
  "local-only": {
    privacy_mode: "local-only",
    cloud_spend_opt_in: false,
    max_cost_usd: 0.0,
    allow_adapters: false,
    escalation_enabled: false,
    description:
      "Air-gapped $0.00 local inference only; blocks paid cloud APIs and external compute adapters.",
  },
  "budget-hybrid": {
    privacy_mode: "hybrid",
    cloud_spend_opt_in: true,
    max_cost_usd: 0.5,
    allow_adapters: false,
    escalation_enabled: true,
    description:
      "Local-first routing with controlled cheap-first escalation to low-cost or frontier cloud APIs.",
  },
  "cloud-multi-model": {
    privacy_mode: "cloud",
    cloud_spend_opt_in: true,
    max_cost_usd: 2.0,
    allow_adapters: false,
    escalation_enabled: true,
    description:
      "Multi-provider cloud routing and cross-family critique for machines without local GPU headroom.",
  },
  "research-multicloud": {
    privacy_mode: "hybrid",
    cloud_spend_opt_in: true,
    max_cost_usd: 5.0,
    allow_adapters: true,
    escalation_enabled: true,
    description:
      "Local + cloud routing with pluggable CLI/HTTP external GPU and research compute adapters enabled.",
  },
});

export const DEFAULT_CONFIG = deepFreeze({
  schema_version: 1,
  active_preset: "local-only",
  privacy_mode: "local-only",
  cloud_spend_opt_in: false,
  max_cost_usd: 0.0,
  block_cloud_on_secret: true,
  redact_always: false,
  max_inline_reply_bytes: null,
  allow_cloud_images: false,
  on_battery_policy: "allow",
  max_gpu_temp_c: 85,
  battery_idle_stop_ms: 120000,
  min_free_ram_mib: 2048,
  min_free_vram_mib: 4096,
  max_gpu_util_pct: 85,
  timeout_ms: 150000,
  max_escalations: 2,
  local_backends: [
    {
      id: "llama-server",
      backend: "llama-server",
      base_url: "http://127.0.0.1:8080/v1",
      enabled: true,
      auto_manage: false,
      idle_stop_ms: 900000,
      num_ctx: 65536,
      llama_server_exe: "llama-server",
      llama_models_preset: "",
      llama_models_max: 1,
      fast_model: "gemma4-26b",
      deep_model: "qwen3.8-27b",
    },
    {
      id: "ollama",
      backend: "ollama",
      base_url: "http://127.0.0.1:11434/v1",
      enabled: true,
      auto_manage: false,
      idle_stop_ms: 900000,
      num_ctx: 32768,
      fast_model: "",
      deep_model: "",
    },
  ],
  cloud_providers: {
    openai: {
      enabled: false,
      base_url: "https://api.openai.com/v1",
      model: "gpt-6-luna",
      frontier_model: "gpt-6.2-sol",
      api_key_env: "OPENAI_API_KEY",
    },
    anthropic: {
      enabled: false,
      base_url: "https://api.anthropic.com/v1",
      model: "claude-haiku-5-5",
      frontier_model: "claude-sonnet-5-6",
      api_key_env: "ANTHROPIC_API_KEY",
    },
    gemini: {
      enabled: false,
      base_url: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-3.5-flash-lite",
      frontier_model: "gemini-3.8-flash",
      api_key_env: "GEMINI_API_KEY",
    },
  },
  custom_presets: {},
  adapters: [],
});

export function getConfigDir(env = process.env) {
  return env?.FUSION_CONFIG_DIR || path.join(os.homedir(), ".config", "fusion-bridge");
}

export function getConfigPath(env = process.env) {
  return env?.FUSION_CONFIG_PATH || path.join(getConfigDir(env), "config.json");
}

export function getLegacyEnvPath(env = process.env) {
  return (
    env?.FUSION_LEGACY_ENV_PATH ||
    path.join(os.homedir(), ".gemini", "config", "fusion-bridge.env")
  );
}

function validatePresetDefinition(presetName, def, errors) {
  if (!isPlainObject(def)) {
    errors.push(`Custom preset "${presetName}" must be a plain object.`);
    return null;
  }

  const base = STARTER_PRESETS["local-only"];
  const normalized = {
    privacy_mode: def.privacy_mode ?? base.privacy_mode,
    cloud_spend_opt_in: def.cloud_spend_opt_in ?? base.cloud_spend_opt_in,
    max_cost_usd: def.max_cost_usd ?? base.max_cost_usd,
    allow_adapters: def.allow_adapters ?? base.allow_adapters,
    escalation_enabled: def.escalation_enabled ?? base.escalation_enabled,
    description: def.description ?? "",
  };

  if (
    typeof normalized.privacy_mode !== "string" ||
    !PRIVACY_MODES.includes(normalized.privacy_mode)
  ) {
    errors.push(
      `Custom preset "${presetName}" has invalid privacy_mode "${normalized.privacy_mode}".`
    );
  }
  if (typeof normalized.cloud_spend_opt_in !== "boolean") {
    errors.push(`Custom preset "${presetName}" cloud_spend_opt_in must be a boolean.`);
  }
  if (
    typeof normalized.max_cost_usd !== "number" ||
    !Number.isFinite(normalized.max_cost_usd) ||
    normalized.max_cost_usd < 0
  ) {
    errors.push(`Custom preset "${presetName}" max_cost_usd must be a non-negative number.`);
  }
  if (typeof normalized.allow_adapters !== "boolean") {
    errors.push(`Custom preset "${presetName}" allow_adapters must be a boolean.`);
  }
  if (typeof normalized.escalation_enabled !== "boolean") {
    errors.push(`Custom preset "${presetName}" escalation_enabled must be a boolean.`);
  }
  if (typeof normalized.description !== "string") {
    errors.push(`Custom preset "${presetName}" description must be a string.`);
  }

  return normalized;
}

// Optional llama-server slot, checkpoint, and KV cache fields read by buildLlamaServerSpawnArgs.
const LLAMA_TUNING_FIELD_RULES = [
  {
    fields: ["hybrid_checkpoints", "kv_unified", "no_kv_unified", "cpu_only"],
    isValid: (v) => typeof v === "boolean",
    expected: "a boolean",
  },
  {
    fields: ["parallel"],
    isValid: (v) => Number.isInteger(v) && (v > 0 || v === -1),
    expected: "a positive integer, or -1 for auto",
  },
  {
    fields: ["ctx_checkpoints", "checkpoint_min_step"],
    isValid: (v) => Number.isInteger(v) && v >= 0,
    expected: "a non-negative integer",
  },
  {
    fields: ["cache_ram_mib"],
    isValid: (v) => Number.isFinite(v) && (v >= 0 || v === -1),
    expected: "a finite non-negative number, or -1 for no limit",
  },
  {
    fields: ["slot_prompt_similarity"],
    isValid: (v) => Number.isFinite(v) && v >= 0 && v <= 1,
    expected: "a number between 0 and 1",
  },
  {
    fields: ["kv_quant_k", "kv_quant_v"],
    isValid: (v) => typeof v === "string" && v.trim().length > 0,
    expected: "a non-empty string",
  },
  {
    fields: ["spec_type"],
    isValid: (v) => typeof v === "string" && LLAMA_SPEC_TYPES.includes(v.trim().toLowerCase()),
    expected: `one of [${LLAMA_SPEC_TYPES.join(", ")}]`,
  },
  {
    fields: ["model_draft"],
    isValid: (v) => typeof v === "string" && v.trim().length > 0,
    expected: "a non-empty string",
  },
  {
    fields: ["spec_draft_n_max"],
    isValid: (v) => Number.isInteger(v) && v >= 1 && v <= 16,
    expected: "an integer between 1 and 16",
  },
  {
    fields: ["spec_draft_p_min"],
    isValid: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1,
    expected: "a number between 0 and 1",
  },
  {
    fields: ["moe_cache_fit"],
    isValid: (v) => typeof v === "boolean",
    expected: "a boolean",
  },
];

/**
 * Copies the optional llama-server tuning fields onto a normalized backend entry.
 * Absent fields stay absent, so the default spawn arguments do not change.
 * Earlier versions ignored these keys, so a bad value is an error only on an entry that is started as llama-server.
 * On any other entry the bad value is dropped and the config still loads.
 */
function applyLlamaTuningFields(item, entry, label, errors) {
  const startsLlamaServer = entry.enabled === true && entry.auto_manage === true && isLlamaServerBackend(entry);

  for (const { fields, isValid, expected } of LLAMA_TUNING_FIELD_RULES) {
    for (const field of fields) {
      const value = item[field];
      if (value === undefined) continue;
      if (!isValid(value)) {
        if (startsLlamaServer) errors.push(`${label}.${field} must be ${expected}.`);
        continue;
      }
      entry[field] =
        typeof value === "string"
          ? field === "spec_type"
            ? value.trim().toLowerCase()
            : value.trim()
          : value;
    }
  }

  const kvK = entry.kv_quant_k ?? "q8_0";
  const kvV = entry.kv_quant_v ?? "q8_0";
  if (startsLlamaServer && kvK !== kvV && entry.cpu_only !== true) {
    errors.push(
      `${label} has asymmetric KV quantization (kv_quant_k "${kvK}", kv_quant_v "${kvV}"); use matching values or set cpu_only to true.`
    );
  }
}

function validateLocalBackends(rawBackends, errors) {
  if (rawBackends === undefined) {
    return deepClone(DEFAULT_CONFIG.local_backends);
  }
  if (!Array.isArray(rawBackends)) {
    errors.push('"local_backends" must be an array.');
    return deepClone(DEFAULT_CONFIG.local_backends);
  }

  const seenIds = new Set();
  const normalized = [];

  for (let i = 0; i < rawBackends.length; i += 1) {
    const item = rawBackends[i];
    const label = `local_backends[${i}]`;
    if (!isPlainObject(item)) {
      errors.push(`${label} must be a plain object.`);
      continue;
    }

    if (typeof item.id !== "string" || item.id.trim().length === 0) {
      errors.push(`${label}.id must be a non-empty string.`);
      continue;
    }
    const id = item.id.trim();
    if (seenIds.has(id)) {
      errors.push(`Duplicate local_backends id "${id}".`);
    }
    seenIds.add(id);

    if (typeof item.backend !== "string" || item.backend.trim().length === 0) {
      errors.push(`${label}.backend must be a non-empty string.`);
    }
    if (!isValidHttpUrl(item.base_url)) {
      errors.push(`${label}.base_url must be a valid http:// or https:// URL.`);
    }

    const enabled = item.enabled ?? true;
    const autoManage = item.auto_manage ?? false;
    const idleStopMs = item.idle_stop_ms ?? 900000;
    const numCtx = item.num_ctx ?? 32768;
    const fastModel = item.fast_model ?? "";
    const deepModel = item.deep_model ?? "";

    if (typeof enabled !== "boolean") {
      errors.push(`${label}.enabled must be a boolean.`);
    }
    if (typeof autoManage !== "boolean") {
      errors.push(`${label}.auto_manage must be a boolean.`);
    }
    if (typeof idleStopMs !== "number" || !Number.isFinite(idleStopMs) || idleStopMs < 0) {
      errors.push(`${label}.idle_stop_ms must be a non-negative number.`);
    }
    if (typeof numCtx !== "number" || !Number.isInteger(numCtx) || numCtx <= 0) {
      errors.push(`${label}.num_ctx must be a positive integer.`);
    }
    if (typeof fastModel !== "string") {
      errors.push(`${label}.fast_model must be a string.`);
    }
    if (typeof deepModel !== "string") {
      errors.push(`${label}.deep_model must be a string.`);
    }

    const entry = {
      id,
      backend: typeof item.backend === "string" ? item.backend.trim() : "",
      base_url: typeof item.base_url === "string" ? item.base_url.trim() : "",
      enabled,
      auto_manage: autoManage,
      idle_stop_ms: idleStopMs,
      num_ctx: numCtx,
      fast_model: fastModel,
      deep_model: deepModel,
    };

    if (item.llama_server_exe !== undefined || entry.backend === "llama-server") {
      const exe = item.llama_server_exe ?? "llama-server";
      if (typeof exe !== "string" || exe.trim().length === 0) {
        errors.push(`${label}.llama_server_exe must be a non-empty string.`);
      }
      entry.llama_server_exe = typeof exe === "string" ? exe.trim() : "llama-server";
    }
    if (item.llama_models_preset !== undefined || entry.backend === "llama-server") {
      const presetPath = item.llama_models_preset ?? "";
      if (typeof presetPath !== "string") {
        errors.push(`${label}.llama_models_preset must be a string.`);
      }
      entry.llama_models_preset = typeof presetPath === "string" ? presetPath : "";
    }
    if (item.llama_models_max !== undefined || entry.backend === "llama-server") {
      const modelsMax = item.llama_models_max ?? 1;
      if (typeof modelsMax !== "number" || !Number.isInteger(modelsMax) || modelsMax < 1) {
        errors.push(`${label}.llama_models_max must be a positive integer.`);
      }
      entry.llama_models_max = modelsMax;
    }
    if (item.magnitude_exe !== undefined || entry.backend === "magnitude") {
      const magExe = item.magnitude_exe ?? "magnitude";
      if (typeof magExe !== "string" || magExe.trim().length === 0) {
        errors.push(`${label}.magnitude_exe must be a non-empty string.`);
      }
      entry.magnitude_exe = typeof magExe === "string" && magExe.trim() ? magExe.trim() : "magnitude";
    }
    if (item.lease_guard !== undefined) {
      if (typeof item.lease_guard !== "boolean") {
        errors.push(`${label}.lease_guard must be a boolean.`);
      } else {
        entry.lease_guard = item.lease_guard;
      }
    }

    for (const vramField of ["vram_mib", "fast_vram_mib", "deep_vram_mib"]) {
      if (item[vramField] !== undefined) {
        if (typeof item[vramField] !== "number" || !Number.isFinite(item[vramField]) || item[vramField] < 0) {
          errors.push(`${label}.${vramField} must be a finite non-negative number.`);
        } else {
          entry[vramField] = item[vramField];
        }
      }
    }

    applyLlamaTuningFields(item, entry, label, errors);

    normalized.push(entry);
  }

  return normalized;
}

function validateCloudProviders(rawProviders, errors, warnings = [], skippedSlots = [], inheritedSkips = []) {
  const defaults = deepClone(DEFAULT_CONFIG.cloud_providers);
  if (rawProviders === undefined) {
    return defaults;
  }
  if (!isPlainObject(rawProviders)) {
    errors.push('"cloud_providers" must be a plain object.');
    return defaults;
  }

  const inheritedByCandidate = new Map();
  for (const rec of inheritedSkips) {
    if (rec && typeof rec.candidate_id === "string") {
      inheritedByCandidate.set(rec.candidate_id, rec);
    }
  }
  const seenSkippedIds = new Set();
  const recordSkip = (rec) => {
    if (!rec || !rec.candidate_id || seenSkippedIds.has(rec.candidate_id)) return;
    seenSkippedIds.add(rec.candidate_id);
    skippedSlots.push(rec);
    if (rec.reason) warnings.push(rec.reason);
  };

  const providerNames = new Set([...Object.keys(defaults), ...Object.keys(rawProviders)]);
  const normalized = {};

  for (const name of providerNames) {
    const base = defaults[name] || {
      enabled: false,
      base_url: "",
      model: "",
      frontier_model: "",
      api_key_env: `${name.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}_API_KEY`,
    };
    const rawEntry = rawProviders[name];
    if (rawEntry === undefined) {
      normalized[name] = base;
      continue;
    }
    if (!isPlainObject(rawEntry)) {
      errors.push(`cloud_providers.${name} must be a plain object.`);
      continue;
    }
    if ("api_key" in rawEntry) {
      errors.push(
        `cloud_providers.${name}.api_key is forbidden; store secrets in environment variables via api_key_env.`
      );
    }

    const rawCostTier = rawEntry.cost_tier ?? base.cost_tier ?? "low";
    const statedCostTier =
      typeof rawCostTier === "string" ? rawCostTier.trim().toLowerCase() : rawCostTier;
    const markedFree = statedCostTier === "free";

    const rawFrontierCostTier = rawEntry.frontier_cost_tier ?? base.frontier_cost_tier;
    const statedFrontierCostTier =
      rawFrontierCostTier !== undefined
        ? typeof rawFrontierCostTier === "string"
          ? rawFrontierCostTier.trim().toLowerCase()
          : rawFrontierCostTier
        : markedFree
          ? "free"
          : "frontier";
    const frontierMarkedFree = statedFrontierCostTier === "free";

    // An entry marked "free" must never pay. Skip omitted paid defaults instead of filling them in.
    const skipPaidDefaultModel = markedFree && rawEntry.model == null && Boolean(base.model);
    const skipPaidDefaultFrontier =
      frontierMarkedFree && rawEntry.frontier_model == null && Boolean(base.frontier_model);

    const merged = {
      enabled: rawEntry.enabled ?? base.enabled,
      base_url: rawEntry.base_url ?? base.base_url,
      model: skipPaidDefaultModel ? "" : (rawEntry.model ?? base.model),
      frontier_model: skipPaidDefaultFrontier ? "" : (rawEntry.frontier_model ?? base.frontier_model),
      api_key_env: rawEntry.api_key_env ?? base.api_key_env,
      cost_tier: rawCostTier,
      frontier_cost_tier: rawFrontierCostTier,
      public_only: rawEntry.public_only,
      data_retention: rawEntry.data_retention,
      enforce_zdr: rawEntry.enforce_zdr,
      context_window: rawEntry.context_window ?? base.context_window,
      frontier_context_window: rawEntry.frontier_context_window ?? base.frontier_context_window,
    };

    const deepCandId = `${name}:deep`;
    const frontierCandId = `${name}:frontier`;
    const inheritedDeep = inheritedByCandidate.get(deepCandId);
    const inheritedFrontier = inheritedByCandidate.get(frontierCandId);
    if (inheritedDeep) {
      recordSkip({ ...inheritedDeep, enabled: Boolean(merged.enabled) });
    } else if (skipPaidDefaultModel) {
      recordSkip({
        candidate_id: deepCandId,
        provider: name,
        slot: "model",
        code: "FREE_ENTRY_SKIPPED_PAID_MODEL",
        enabled: Boolean(merged.enabled),
        reason: `Skipping cloud_providers.${name}.model: entry is marked "free" without a named model, so paid default "${base.model}" will not be used.`,
      });
    } else if (
      markedFree &&
      merged.enabled &&
      typeof merged.model === "string" &&
      merged.model.trim().length === 0
    ) {
      recordSkip({
        candidate_id: deepCandId,
        provider: name,
        slot: "model",
        code: "FREE_ENTRY_SKIPPED_PAID_MODEL",
        enabled: true,
        reason: `Skipping cloud_providers.${name}.model: entry is marked "free" without a named model.`,
      });
    }

    if (inheritedFrontier) {
      recordSkip({ ...inheritedFrontier, enabled: Boolean(merged.enabled) });
    } else if (skipPaidDefaultFrontier) {
      recordSkip({
        candidate_id: frontierCandId,
        provider: name,
        slot: "frontier_model",
        code: "FREE_ENTRY_SKIPPED_PAID_MODEL",
        enabled: Boolean(merged.enabled),
        reason: `Skipping cloud_providers.${name}.frontier_model: entry is marked "free" without a named frontier model, so paid default "${base.frontier_model}" will not be used.`,
      });
    }

    if (typeof merged.enabled !== "boolean") {
      errors.push(`cloud_providers.${name}.enabled must be a boolean.`);
    }
    if (!isValidHttpUrl(merged.base_url)) {
      errors.push(`cloud_providers.${name}.base_url must be a valid http:// or https:// URL.`);
    }
    if (
      typeof merged.model !== "string" ||
      (!markedFree && merged.enabled && merged.model.trim().length === 0)
    ) {
      errors.push(`cloud_providers.${name}.model must be a non-empty string when enabled.`);
    }
    if (typeof merged.frontier_model !== "string") {
      errors.push(`cloud_providers.${name}.frontier_model must be a string.`);
    }
    if (
      typeof merged.api_key_env !== "string" ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(merged.api_key_env)
    ) {
      errors.push(
        `cloud_providers.${name}.api_key_env must be a valid environment variable identifier.`
      );
    }

    const normalizedCostTier = statedCostTier;
    if (typeof statedCostTier !== "string" || !COST_TIERS.includes(statedCostTier)) {
      errors.push(`cloud_providers.${name}.cost_tier must be one of: ${COST_TIERS.join(", ")}.`);
    }

    const effectiveFrontierCostTier = statedFrontierCostTier;
    if (
      typeof effectiveFrontierCostTier !== "string" ||
      !COST_TIERS.includes(effectiveFrontierCostTier)
    ) {
      errors.push(
        `cloud_providers.${name}.frontier_cost_tier must be one of: ${COST_TIERS.join(", ")}.`
      );
    }

    let normalizedDataRetention;
    if (merged.data_retention !== undefined) {
      normalizedDataRetention =
        typeof merged.data_retention === "string"
          ? merged.data_retention.trim().toLowerCase()
          : merged.data_retention;
      if (
        typeof normalizedDataRetention !== "string" ||
        !DATA_RETENTION_POLICIES.includes(normalizedDataRetention)
      ) {
        errors.push(
          `cloud_providers.${name}.data_retention must be one of: ${DATA_RETENTION_POLICIES.join(", ")}.`
        );
      }
    }

    if (merged.enforce_zdr !== undefined && typeof merged.enforce_zdr !== "boolean") {
      errors.push(`cloud_providers.${name}.enforce_zdr must be a boolean.`);
    }

    const isOpenRouter = isOpenRouterBaseUrl(merged.base_url);
    if (normalizedDataRetention === "trains_or_logs" && rawEntry.public_only === false) {
      errors.push(
        `cloud_providers.${name}.public_only cannot be false when data_retention="trains_or_logs".`
      );
    }
    if (isOpenRouter && normalizedDataRetention === "zdr" && rawEntry.enforce_zdr === false) {
      errors.push(
        `cloud_providers.${name}.enforce_zdr must be true for OpenRouter when data_retention="zdr".`
      );
    }

    const effectiveEnforceZdr =
      rawEntry.enforce_zdr !== undefined
        ? rawEntry.enforce_zdr
        : isOpenRouter && normalizedDataRetention === "zdr"
          ? true
          : false;

    const effectivePublicOnly =
      rawEntry.public_only !== undefined
        ? rawEntry.public_only
        : normalizedDataRetention === "zdr" || normalizedDataRetention === "no_training"
          ? false
          : normalizedDataRetention === "trains_or_logs" || markedFree
            ? true
            : false;
    if (typeof effectivePublicOnly !== "boolean") {
      errors.push(`cloud_providers.${name}.public_only must be a boolean.`);
    }

    if (
      merged.context_window !== undefined &&
      (typeof merged.context_window !== "number" ||
        !Number.isInteger(merged.context_window) ||
        merged.context_window <= 0)
    ) {
      errors.push(`cloud_providers.${name}.context_window must be a positive integer.`);
    }
    if (
      merged.frontier_context_window !== undefined &&
      (typeof merged.frontier_context_window !== "number" ||
        !Number.isInteger(merged.frontier_context_window) ||
        merged.frontier_context_window <= 0)
    ) {
      errors.push(`cloud_providers.${name}.frontier_context_window must be a positive integer.`);
    }

    normalized[name] = {
      enabled: merged.enabled,
      base_url: typeof merged.base_url === "string" ? merged.base_url.trim() : "",
      model: typeof merged.model === "string" ? merged.model.trim() : "",
      frontier_model:
        typeof merged.frontier_model === "string" ? merged.frontier_model.trim() : "",
      api_key_env: typeof merged.api_key_env === "string" ? merged.api_key_env : "",
      ...(rawEntry.cost_tier !== undefined || normalizedCostTier !== "low"
        ? { cost_tier: normalizedCostTier }
        : {}),
      ...(rawEntry.frontier_cost_tier !== undefined || markedFree
        ? { frontier_cost_tier: effectiveFrontierCostTier }
        : {}),
      ...(rawEntry.public_only !== undefined ||
      rawEntry.data_retention !== undefined ||
      markedFree
        ? { public_only: effectivePublicOnly }
        : {}),
      ...(rawEntry.data_retention !== undefined &&
      typeof normalizedDataRetention === "string" &&
      DATA_RETENTION_POLICIES.includes(normalizedDataRetention)
        ? { data_retention: normalizedDataRetention }
        : {}),
      ...(rawEntry.enforce_zdr !== undefined || effectiveEnforceZdr === true
        ? { enforce_zdr: effectiveEnforceZdr }
        : {}),
      ...(merged.context_window !== undefined ? { context_window: merged.context_window } : {}),
      ...(merged.frontier_context_window !== undefined
        ? { frontier_context_window: merged.frontier_context_window }
        : {}),
    };
  }

  return normalized;
}

function validateRoles(rawRoles, errors) {
  if (rawRoles === undefined) {
    return undefined;
  }
  if (!isPlainObject(rawRoles)) {
    errors.push('"roles" must be a plain object.');
    return undefined;
  }

  const normalized = {};
  for (const [roleName, binding] of Object.entries(rawRoles)) {
    if (!ROUTING_ROLES.includes(roleName)) {
      errors.push(`roles.${roleName} is not supported; use one of: ${ROUTING_ROLES.join(", ")}.`);
      continue;
    }
    if (!isPlainObject(binding)) {
      errors.push(`roles.${roleName} must be a plain object.`);
      continue;
    }
    for (const key of Object.keys(binding)) {
      if (key !== "backend_id" && key !== "model") {
        errors.push(`roles.${roleName}.${key} is not allowed; use backend_id and/or model.`);
      }
    }
    const out = {};
    if (binding.backend_id !== undefined) {
      if (typeof binding.backend_id !== "string" || binding.backend_id.trim().length === 0) {
        errors.push(`roles.${roleName}.backend_id must be a non-empty string.`);
      } else {
        out.backend_id = binding.backend_id.trim();
      }
    }
    if (binding.model !== undefined) {
      if (typeof binding.model !== "string" || binding.model.trim().length === 0) {
        errors.push(`roles.${roleName}.model must be a non-empty string.`);
      } else {
        out.model = binding.model.trim();
      }
    }
    if (!out.backend_id && !out.model) {
      errors.push(`roles.${roleName} must specify backend_id and/or model.`);
      continue;
    }
    normalized[roleName] = out;
  }
  return normalized;
}

/**
 * Validates and normalizes a configuration object.
 * Merges starter/custom preset defaults + explicit user overrides.
 * @param {unknown} raw
 * @returns {{ ok: boolean, errors: string[], config: object }}
 */
export function validateConfig(raw = {}) {
  const errors = [];
  const warnings = [];
  const skippedSlots = [];
  const fallbackConfig = {
    ...deepClone(DEFAULT_CONFIG),
    allow_adapters: STARTER_PRESETS["local-only"].allow_adapters,
    escalation_enabled: STARTER_PRESETS["local-only"].escalation_enabled,
  };

  if (!isPlainObject(raw)) {
    return {
      ok: false,
      errors: ["Configuration root must be a plain object."],
      warnings: [],
      config: fallbackConfig,
    };
  }

  const schemaVersion = raw.schema_version ?? CONFIG_SCHEMA_VERSION;
  if (schemaVersion !== CONFIG_SCHEMA_VERSION) {
    errors.push(`"schema_version" must be ${CONFIG_SCHEMA_VERSION}.`);
  }

  const normalizedCustomPresets = {};
  if (raw.custom_presets !== undefined) {
    if (!isPlainObject(raw.custom_presets)) {
      errors.push('"custom_presets" must be a plain object.');
    } else {
      for (const [presetName, presetDef] of Object.entries(raw.custom_presets)) {
        if (presetName.trim().length === 0) {
          errors.push("Custom preset name must be non-empty.");
          continue;
        }
        const validatedPreset = validatePresetDefinition(presetName, presetDef, errors);
        if (validatedPreset) {
          normalizedCustomPresets[presetName] = validatedPreset;
        }
      }
    }
  }

  const activePreset = raw.active_preset ?? DEFAULT_CONFIG.active_preset;
  if (typeof activePreset !== "string" || activePreset.trim().length === 0) {
    errors.push('"active_preset" must be a non-empty string.');
  }

  const resolvedPreset =
    (typeof activePreset === "string" &&
      (Object.hasOwn(normalizedCustomPresets, activePreset)
        ? normalizedCustomPresets[activePreset]
        : Object.hasOwn(STARTER_PRESETS, activePreset)
          ? STARTER_PRESETS[activePreset]
          : null)) ||
    null;

  if (typeof activePreset === "string" && activePreset.trim().length > 0 && !resolvedPreset) {
    errors.push(
      `Unknown active_preset "${activePreset}". Must match a starter preset or custom_presets entry.`
    );
  }

  const presetBase = resolvedPreset || STARTER_PRESETS["local-only"];

  const privacyMode = raw.privacy_mode ?? presetBase.privacy_mode;
  const cloudSpendOptIn = raw.cloud_spend_opt_in ?? presetBase.cloud_spend_opt_in;
  const maxCostUsd = raw.max_cost_usd ?? presetBase.max_cost_usd;
  const allowAdapters = raw.allow_adapters ?? presetBase.allow_adapters;
  const escalationEnabled = raw.escalation_enabled ?? presetBase.escalation_enabled;
  const blockCloudOnSecret = raw.block_cloud_on_secret ?? DEFAULT_CONFIG.block_cloud_on_secret;
  const redactAlways = raw.redact_always ?? DEFAULT_CONFIG.redact_always;
  const allowCloudImages = raw.allow_cloud_images ?? DEFAULT_CONFIG.allow_cloud_images;
  const maxInlineReplyBytes = raw.max_inline_reply_bytes ?? DEFAULT_CONFIG.max_inline_reply_bytes;
  const onBatteryPolicy = raw.on_battery_policy ?? DEFAULT_CONFIG.on_battery_policy;
  const maxGpuTempC = raw.max_gpu_temp_c ?? DEFAULT_CONFIG.max_gpu_temp_c;
  const batteryIdleStopMs = raw.battery_idle_stop_ms ?? DEFAULT_CONFIG.battery_idle_stop_ms;
  const minFreeRamMib = raw.min_free_ram_mib ?? DEFAULT_CONFIG.min_free_ram_mib;
  const minFreeVramMib = raw.min_free_vram_mib ?? DEFAULT_CONFIG.min_free_vram_mib;
  const maxGpuUtilPct = raw.max_gpu_util_pct ?? DEFAULT_CONFIG.max_gpu_util_pct;
  const timeoutMs = raw.timeout_ms ?? DEFAULT_CONFIG.timeout_ms;
  const maxEscalations = raw.max_escalations ?? DEFAULT_CONFIG.max_escalations;
  const hasNoQwen = raw.no_qwen !== undefined;
  if (hasNoQwen && typeof raw.no_qwen !== "boolean") {
    errors.push('"no_qwen" must be a boolean.');
  }

  if (typeof privacyMode !== "string" || !PRIVACY_MODES.includes(privacyMode)) {
    errors.push(`"privacy_mode" must be one of: ${PRIVACY_MODES.join(", ")}.`);
  }
  if (typeof cloudSpendOptIn !== "boolean") {
    errors.push('"cloud_spend_opt_in" must be a boolean.');
  }
  if (typeof maxCostUsd !== "number" || !Number.isFinite(maxCostUsd) || maxCostUsd < 0) {
    errors.push('"max_cost_usd" must be a finite non-negative number.');
  }
  if (typeof allowAdapters !== "boolean") {
    errors.push('"allow_adapters" must be a boolean.');
  }
  if (typeof escalationEnabled !== "boolean") {
    errors.push('"escalation_enabled" must be a boolean.');
  }
  if (typeof blockCloudOnSecret !== "boolean") {
    errors.push('"block_cloud_on_secret" must be a boolean.');
  }
  if (typeof redactAlways !== "boolean") {
    errors.push('"redact_always" must be a boolean.');
  }
  if (typeof allowCloudImages !== "boolean") {
    errors.push('"allow_cloud_images" must be a boolean.');
  }
  if (
    maxInlineReplyBytes !== null &&
    maxInlineReplyBytes !== 0 &&
    !(Number.isInteger(maxInlineReplyBytes) && maxInlineReplyBytes >= 1024 && maxInlineReplyBytes <= 9500)
  ) {
    errors.push('"max_inline_reply_bytes" must be 0 (no limit) or a whole number from 1024 to 9500.');
  }
  if (typeof onBatteryPolicy !== "string" || !ON_BATTERY_POLICIES.includes(onBatteryPolicy)) {
    errors.push(`"on_battery_policy" must be one of: ${ON_BATTERY_POLICIES.join(", ")}.`);
  }
  if (
    typeof maxGpuTempC !== "number" ||
    !Number.isFinite(maxGpuTempC) ||
    maxGpuTempC < 0 ||
    maxGpuTempC > 120
  ) {
    errors.push('"max_gpu_temp_c" must be a finite number between 0 and 120.');
  }
  if (
    typeof batteryIdleStopMs !== "number" ||
    !Number.isFinite(batteryIdleStopMs) ||
    batteryIdleStopMs < 0
  ) {
    errors.push('"battery_idle_stop_ms" must be a finite non-negative number.');
  }
  if (
    typeof minFreeRamMib !== "number" ||
    !Number.isFinite(minFreeRamMib) ||
    minFreeRamMib < 0
  ) {
    errors.push('"min_free_ram_mib" must be a finite non-negative number.');
  }
  if (
    typeof minFreeVramMib !== "number" ||
    !Number.isFinite(minFreeVramMib) ||
    minFreeVramMib < 0
  ) {
    errors.push('"min_free_vram_mib" must be a finite non-negative number.');
  }
  if (
    typeof maxGpuUtilPct !== "number" ||
    !Number.isFinite(maxGpuUtilPct) ||
    maxGpuUtilPct <= 0 ||
    maxGpuUtilPct > 100
  ) {
    errors.push('"max_gpu_util_pct" must be a number in (0, 100].');
  }
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    errors.push('"timeout_ms" must be a finite positive number.');
  }
  if (
    typeof maxEscalations !== "number" ||
    !Number.isInteger(maxEscalations) ||
    maxEscalations < 0 ||
    maxEscalations > 10
  ) {
    errors.push('"max_escalations" must be an integer between 0 and 10.');
  }

  const localBackends = validateLocalBackends(raw.local_backends, errors);
  const cloudProviders = validateCloudProviders(
    raw.cloud_providers,
    errors,
    warnings,
    skippedSlots,
    getConfigSkippedFreeSlots(raw)
  );
  const roles = validateRoles(raw.roles, errors);
  const projectRules = validateProjectRules(raw.project_rules, errors);

  const normalizedAdapters = [];
  if (raw.adapters !== undefined) {
    if (!Array.isArray(raw.adapters)) {
      errors.push('"adapters" must be an array.');
    } else {
      const seenAdapterIds = new Set();
      for (let i = 0; i < raw.adapters.length; i += 1) {
        const res = validateAdapterDefinition(raw.adapters[i]);
        if (!res.ok) {
          for (const err of res.errors) {
            errors.push(`adapters[${i}]: ${err}`);
          }
        } else if (res.adapter) {
          if (seenAdapterIds.has(res.adapter.id)) {
            errors.push(`Duplicate adapter id "${res.adapter.id}".`);
          }
          seenAdapterIds.add(res.adapter.id);
          normalizedAdapters.push(res.adapter);
        }
      }
    }
  }

  const config = {
    schema_version: CONFIG_SCHEMA_VERSION,
    active_preset: typeof activePreset === "string" ? activePreset : DEFAULT_CONFIG.active_preset,
    privacy_mode: privacyMode,
    cloud_spend_opt_in: cloudSpendOptIn,
    max_cost_usd: maxCostUsd,
    allow_adapters: allowAdapters,
    escalation_enabled: escalationEnabled,
    block_cloud_on_secret: blockCloudOnSecret,
    redact_always: redactAlways,
    allow_cloud_images: allowCloudImages,
    max_inline_reply_bytes: maxInlineReplyBytes,
    on_battery_policy: onBatteryPolicy,
    max_gpu_temp_c: maxGpuTempC,
    battery_idle_stop_ms: batteryIdleStopMs,
    min_free_ram_mib: minFreeRamMib,
    min_free_vram_mib: minFreeVramMib,
    max_gpu_util_pct: maxGpuUtilPct,
    timeout_ms: timeoutMs,
    max_escalations: maxEscalations,
    local_backends: localBackends,
    cloud_providers: cloudProviders,
    custom_presets: normalizedCustomPresets,
    adapters: normalizedAdapters,
    ...(roles !== undefined ? { roles } : {}),
    ...(projectRules !== undefined ? { project_rules: projectRules } : {}),
    ...(typeof raw.no_qwen === "boolean" ? { no_qwen: raw.no_qwen } : {}),
  };

  attachSkippedFreeSlots(config, skippedSlots);

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    config,
  };
}

function parseEnvContent(text) {
  const vars = {};
  const lines = text.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const withoutExport = trimmed.startsWith("export ")
      ? trimmed.slice("export ".length).trim()
      : trimmed;
    const eqIdx = withoutExport.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }

    const key = withoutExport.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }

    let value = withoutExport.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      const commentIdx = value.search(/\s+#/);
      if (commentIdx !== -1) {
        value = value.slice(0, commentIdx).trim();
      }
    }

    vars[key] = value;
  }

  return vars;
}

function parseEnvBoolean(raw) {
  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }
  return raw;
}

function parseEnvNumber(raw, integerOnly = false) {
  const num = Number(raw.trim());
  if (!Number.isFinite(num)) {
    return raw;
  }
  if (integerOnly && !Number.isInteger(num)) {
    return raw;
  }
  return num;
}

export function mapFusionEnvToPartialConfig(envMap) {
  const partial = {};
  if (!isPlainObject(envMap)) {
    return partial;
  }

  const getNonEmpty = (key) => {
    const val = envMap[key];
    return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
  };

  const preset = getNonEmpty("FUSION_ACTIVE_PRESET") ?? getNonEmpty("FUSION_PRESET");
  if (preset !== undefined) {
    partial.active_preset = preset;
  }

  const privacyMode = getNonEmpty("FUSION_PRIVACY_MODE");
  if (privacyMode !== undefined) {
    partial.privacy_mode = privacyMode;
  }

  const onBatteryPolicy = getNonEmpty("FUSION_ON_BATTERY_POLICY");
  if (onBatteryPolicy !== undefined) {
    partial.on_battery_policy = onBatteryPolicy;
  }

  const boolMappings = [
    ["FUSION_CLOUD_SPEND_OPT_IN", "cloud_spend_opt_in"],
    ["FUSION_ALLOW_ADAPTERS", "allow_adapters"],
    ["FUSION_ESCALATION_ENABLED", "escalation_enabled"],
    ["FUSION_BLOCK_CLOUD_ON_SECRET", "block_cloud_on_secret"],
    ["FUSION_REDACT_ALWAYS", "redact_always"],
    ["FUSION_ALLOW_CLOUD_IMAGES", "allow_cloud_images"],
  ];
  for (const [envKey, propKey] of boolMappings) {
    const raw = getNonEmpty(envKey);
    if (raw !== undefined) {
      partial[propKey] = parseEnvBoolean(raw);
    }
  }

  const numMappings = [
    ["FUSION_MAX_COST_USD", "max_cost_usd", false],
    ["FUSION_MIN_FREE_VRAM_MIB", "min_free_vram_mib", false],
    ["FUSION_MIN_FREE_RAM_MIB", "min_free_ram_mib", false],
    ["FUSION_MAX_GPU_UTIL_PCT", "max_gpu_util_pct", false],
    ["FUSION_MAX_GPU_TEMP_C", "max_gpu_temp_c", false],
    ["FUSION_BATTERY_IDLE_STOP_MS", "battery_idle_stop_ms", false],
    ["FUSION_TIMEOUT_MS", "timeout_ms", false],
    ["FUSION_MAX_ESCALATIONS", "max_escalations", true],
  ];
  for (const [envKey, propKey, integerOnly] of numMappings) {
    const raw = getNonEmpty(envKey);
    if (raw !== undefined) {
      partial[propKey] = parseEnvNumber(raw, integerOnly);
    }
  }

  const backendOverrides = {};
  const ensureBackend = (id) => {
    if (!backendOverrides[id]) {
      backendOverrides[id] = {};
    }
    return backendOverrides[id];
  };

  const rawExplicitBackend = getNonEmpty("FUSION_BACKEND") ?? getNonEmpty("FUSION_LOCAL_BACKEND");
  const explicitBackend = rawExplicitBackend?.toLowerCase();
  const genericUrl = getNonEmpty("FUSION_LOCAL_BASE_URL") ?? getNonEmpty("FUSION_BASE_URL");
  const primaryBackendId =
    explicitBackend === "ollama" ||
    ((explicitBackend === undefined || explicitBackend === "auto") &&
      genericUrl?.includes(":11434"))
      ? "ollama"
      : "llama-server";

  if (explicitBackend === "ollama" || explicitBackend === "llama-server") {
    ensureBackend(explicitBackend).enabled = true;
  }
  const genericEnabled = getNonEmpty("FUSION_LOCAL_ENABLED");
  if (genericEnabled !== undefined) {
    ensureBackend(primaryBackendId).enabled = parseEnvBoolean(genericEnabled);
  }
  if (genericUrl !== undefined) {
    ensureBackend(primaryBackendId).base_url = genericUrl;
  }
  const genericModel = getNonEmpty("FUSION_LOCAL_MODEL");
  const genericFast =
    getNonEmpty("FUSION_FAST_MODEL") ?? getNonEmpty("FUSION_LOCAL_FAST_MODEL") ?? genericModel;
  if (genericFast !== undefined) {
    ensureBackend(primaryBackendId).fast_model = genericFast;
  }
  const genericDeep =
    getNonEmpty("FUSION_DEEP_MODEL") ?? getNonEmpty("FUSION_LOCAL_DEEP_MODEL") ?? genericModel;
  if (genericDeep !== undefined) {
    ensureBackend(primaryBackendId).deep_model = genericDeep;
  }
  const genericCtx = getNonEmpty("FUSION_NUM_CTX") ?? getNonEmpty("FUSION_LOCAL_NUM_CTX");
  if (genericCtx !== undefined) {
    ensureBackend(primaryBackendId).num_ctx = parseEnvNumber(genericCtx, true);
  }
  const genericAutoManage =
    getNonEmpty("FUSION_AUTO_MANAGE") ?? getNonEmpty("FUSION_LOCAL_AUTO_MANAGE");
  if (genericAutoManage !== undefined) {
    ensureBackend(primaryBackendId).auto_manage = parseEnvBoolean(genericAutoManage);
  }
  const genericIdleStop =
    getNonEmpty("FUSION_IDLE_STOP_MS") ?? getNonEmpty("FUSION_LOCAL_IDLE_STOP_MS");
  if (genericIdleStop !== undefined) {
    ensureBackend(primaryBackendId).idle_stop_ms = parseEnvNumber(genericIdleStop, false);
  }

  // llama-server specific overrides
  const llamaUrl =
    getNonEmpty("FUSION_LLAMA_BASE_URL") ?? getNonEmpty("FUSION_LLAMA_SERVER_URL");
  if (llamaUrl !== undefined) {
    ensureBackend("llama-server").base_url = llamaUrl;
  }
  const llamaEnabled = getNonEmpty("FUSION_LLAMA_ENABLED");
  if (llamaEnabled !== undefined) {
    ensureBackend("llama-server").enabled = parseEnvBoolean(llamaEnabled);
  }
  const llamaExe = getNonEmpty("FUSION_LLAMA_SERVER_EXE") ?? getNonEmpty("LLAMA_SERVER_EXE");
  if (llamaExe !== undefined) {
    ensureBackend("llama-server").llama_server_exe = llamaExe;
  }
  if (typeof envMap.FUSION_LLAMA_MODELS_PRESET === "string") {
    ensureBackend("llama-server").llama_models_preset = envMap.FUSION_LLAMA_MODELS_PRESET.trim();
  }
  const llamaMax = getNonEmpty("FUSION_LLAMA_MODELS_MAX");
  if (llamaMax !== undefined) {
    ensureBackend("llama-server").llama_models_max = parseEnvNumber(llamaMax, true);
  }
  const llamaFast = getNonEmpty("FUSION_LLAMA_FAST_MODEL");
  if (llamaFast !== undefined) {
    ensureBackend("llama-server").fast_model = llamaFast;
  }
  const llamaDeep = getNonEmpty("FUSION_LLAMA_DEEP_MODEL");
  if (llamaDeep !== undefined) {
    ensureBackend("llama-server").deep_model = llamaDeep;
  }
  const llamaCtx = getNonEmpty("FUSION_LLAMA_NUM_CTX");
  if (llamaCtx !== undefined) {
    ensureBackend("llama-server").num_ctx = parseEnvNumber(llamaCtx, true);
  }
  const llamaAutoManage = getNonEmpty("FUSION_LLAMA_AUTO_MANAGE");
  if (llamaAutoManage !== undefined) {
    ensureBackend("llama-server").auto_manage = parseEnvBoolean(llamaAutoManage);
  }
  const llamaIdleStop = getNonEmpty("FUSION_LLAMA_IDLE_STOP_MS");
  if (llamaIdleStop !== undefined) {
    ensureBackend("llama-server").idle_stop_ms = parseEnvNumber(llamaIdleStop, false);
  }

  // ollama specific overrides
  const ollamaUrl = getNonEmpty("FUSION_OLLAMA_BASE_URL") ?? getNonEmpty("FUSION_OLLAMA_URL");
  if (ollamaUrl !== undefined) {
    ensureBackend("ollama").base_url = ollamaUrl;
  }
  const ollamaEnabled = getNonEmpty("FUSION_OLLAMA_ENABLED");
  if (ollamaEnabled !== undefined) {
    ensureBackend("ollama").enabled = parseEnvBoolean(ollamaEnabled);
  }
  const ollamaFast =
    getNonEmpty("FUSION_OLLAMA_FAST_MODEL") ?? getNonEmpty("FUSION_OLLAMA_MODEL");
  if (ollamaFast !== undefined) {
    ensureBackend("ollama").fast_model = ollamaFast;
  }
  const ollamaDeep = getNonEmpty("FUSION_OLLAMA_DEEP_MODEL");
  if (ollamaDeep !== undefined) {
    ensureBackend("ollama").deep_model = ollamaDeep;
  }
  const ollamaCtx = getNonEmpty("FUSION_OLLAMA_NUM_CTX");
  if (ollamaCtx !== undefined) {
    ensureBackend("ollama").num_ctx = parseEnvNumber(ollamaCtx, true);
  }
  const ollamaAutoManage = getNonEmpty("FUSION_OLLAMA_AUTO_MANAGE");
  if (ollamaAutoManage !== undefined) {
    ensureBackend("ollama").auto_manage = parseEnvBoolean(ollamaAutoManage);
  }
  const ollamaIdleStop = getNonEmpty("FUSION_OLLAMA_IDLE_STOP_MS");
  if (ollamaIdleStop !== undefined) {
    ensureBackend("ollama").idle_stop_ms = parseEnvNumber(ollamaIdleStop, false);
  }

  if (Object.keys(backendOverrides).length > 0) {
    partial._backend_overrides = backendOverrides;
  }

  // Cloud provider overrides (never reads or copies raw API secret values)
  const cloudOverrides = {};
  for (const provider of ["openai", "anthropic", "gemini"]) {
    const prefix = `FUSION_${provider.toUpperCase()}_`;
    const enabled = getNonEmpty(`${prefix}ENABLED`);
    const baseUrl =
      getNonEmpty(`${prefix}BASE_URL`) ??
      (provider === "openai" ? getNonEmpty("OPENAI_BASE_URL") : undefined);
    const model = getNonEmpty(`${prefix}MODEL`);
    const frontierModel = getNonEmpty(`${prefix}FRONTIER_MODEL`);
    const fallbackModel =
      provider === "openai" ? getNonEmpty("FUSION_OPENAI_FALLBACK_MODEL") : undefined;

    let resolvedModel = model;
    let resolvedFrontierModel = frontierModel;
    if (fallbackModel !== undefined) {
      if (resolvedFrontierModel === undefined && resolvedModel !== undefined) {
        resolvedFrontierModel = resolvedModel;
        resolvedModel = fallbackModel;
      } else if (resolvedModel === undefined) {
        resolvedModel = fallbackModel;
      }
    }

    if (
      enabled !== undefined ||
      baseUrl !== undefined ||
      resolvedModel !== undefined ||
      resolvedFrontierModel !== undefined
    ) {
      cloudOverrides[provider] = {};
      if (enabled !== undefined) {
        cloudOverrides[provider].enabled = parseEnvBoolean(enabled);
      }
      if (baseUrl !== undefined) {
        cloudOverrides[provider].base_url = baseUrl;
      }
      if (resolvedModel !== undefined) {
        cloudOverrides[provider].model = resolvedModel;
      }
      if (resolvedFrontierModel !== undefined) {
        cloudOverrides[provider].frontier_model = resolvedFrontierModel;
      }
    }
  }

  if (Object.keys(cloudOverrides).length > 0) {
    partial.cloud_providers = cloudOverrides;
  }

  return partial;
}

function applyBackendOverridesToBackends(baseBackends, backendOverrides) {
  const list = Array.isArray(baseBackends)
    ? deepClone(baseBackends)
    : deepClone(DEFAULT_CONFIG.local_backends);

  for (const [id, patch] of Object.entries(backendOverrides)) {
    const idx = list.findIndex((item) => isPlainObject(item) && item.id === id);
    if (idx !== -1) {
      list[idx] = { ...list[idx], ...patch };
    } else {
      const defEntry = DEFAULT_CONFIG.local_backends.find((b) => b.id === id) || {
        id,
        backend: id,
        base_url: "http://127.0.0.1:8080/v1",
        enabled: true,
        auto_manage: false,
        idle_stop_ms: 900000,
        num_ctx: 32768,
        fast_model: "",
        deep_model: "",
      };
      list.push({ ...deepClone(defEntry), ...patch });
    }
  }

  return list;
}

export function finalizePartialEnvConfig(mappedPartial, baseConfig = null) {
  const { _backend_overrides: backendOverrides, cloud_providers: cloudPatch, ...rest } =
    mappedPartial;
  const result = baseConfig ? { ...deepClone(baseConfig), ...rest } : { ...rest };

  if (backendOverrides) {
    result.local_backends = applyBackendOverridesToBackends(
      baseConfig?.local_backends,
      backendOverrides
    );
  }

  if (cloudPatch) {
    const mergedProviders = isPlainObject(baseConfig?.cloud_providers)
      ? deepClone(baseConfig.cloud_providers)
      : {};
    const skippedEnvSlots = [...getConfigSkippedFreeSlots(baseConfig)];
    for (const [provider, patch] of Object.entries(cloudPatch)) {
      const prev = isPlainObject(mergedProviders[provider]) ? mergedProviders[provider] : {};
      const next = { ...prev, ...patch };
      const prevCostTier =
        typeof prev.cost_tier === "string" ? prev.cost_tier.trim().toLowerCase() : "";
      const prevFrontierCostTier =
        typeof prev.frontier_cost_tier === "string"
          ? prev.frontier_cost_tier.trim().toLowerCase()
          : prevCostTier === "free"
            ? "free"
            : "";
      const prevModel = typeof prev.model === "string" ? prev.model.trim() : "";
      const nextModel = typeof patch.model === "string" ? patch.model.trim() : "";
      const modelChanged = patch.model !== undefined && nextModel !== prevModel;
      const prevFrontierModel =
        typeof prev.frontier_model === "string" ? prev.frontier_model.trim() : "";
      const nextFrontierModel =
        typeof patch.frontier_model === "string" ? patch.frontier_model.trim() : "";
      const frontierChanged =
        patch.frontier_model !== undefined && nextFrontierModel !== prevFrontierModel;

      const changedFreeModel = modelChanged && prevCostTier === "free";
      const changedFreeFrontier = frontierChanged && prevFrontierCostTier === "free";
      // An entry marked "free" must never pay. Skip env overrides that change its model.
      if (changedFreeModel) {
        next.model = "";
        next.cost_tier = "free";
        if (
          !frontierChanged &&
          prevFrontierCostTier === "free" &&
          next.frontier_cost_tier === undefined
        ) {
          next.frontier_cost_tier = "free";
        }
        skippedEnvSlots.push({
          candidate_id: `${provider}:deep`,
          provider,
          slot: "model",
          code: "FREE_ENTRY_SKIPPED_PAID_MODEL",
          enabled: Boolean(next.enabled),
          reason: `Skipping cloud_providers.${provider}.model: entry is marked "free", so environment override to "${nextModel}" will not be dispatched as paid.`,
        });
      }
      if (changedFreeFrontier) {
        next.frontier_model = "";
        next.frontier_cost_tier = "free";
        skippedEnvSlots.push({
          candidate_id: `${provider}:frontier`,
          provider,
          slot: "frontier_model",
          code: "FREE_ENTRY_SKIPPED_PAID_MODEL",
          enabled: Boolean(next.enabled),
          reason: `Skipping cloud_providers.${provider}.frontier_model: entry is marked "free", so environment override to "${nextFrontierModel}" will not be dispatched as paid.`,
        });
      }
      if ((changedFreeModel || changedFreeFrontier) && prevCostTier === "free") {
        const retention =
          typeof next.data_retention === "string" ? next.data_retention.trim().toLowerCase() : "";
        if (next.public_only === undefined && retention !== "zdr" && retention !== "no_training") {
          next.public_only = true;
        }
      }
      mergedProviders[provider] = next;
    }
    result.cloud_providers = mergedProviders;
    attachSkippedFreeSlots(result, skippedEnvSlots);
  }

  return result;
}

/**
 * Parses a legacy `.env` file safely if present and maps recognized FUSION_* keys
 * to a partial configuration object. Never copies API secret values into config.
 * @param {string} envFilePath
 * @returns {object}
 */
export function loadLegacyEnvConfig(envFilePath) {
  if (typeof envFilePath !== "string" || envFilePath.trim().length === 0) {
    return {};
  }
  if (!fs.existsSync(envFilePath)) {
    return {};
  }

  const content = fs.readFileSync(envFilePath, "utf8");
  const parsedVars = parseEnvContent(content);
  const mapped = mapFusionEnvToPartialConfig(parsedVars);
  return finalizePartialEnvConfig(mapped);
}

/**
 * Loads config.json if present (else legacy .env if present, else DEFAULT_CONFIG),
 * overlays FUSION_* environment overrides, validates, and returns normalized config.
 * Never writes to disk.
 * @param {{ configPath?: string, env?: Record<string, string | undefined>, legacyEnvPath?: string }} options
 * @returns {object}
 */
export function loadConfig(options = {}) {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? getConfigPath(env);
  const legacyEnvPath = options.legacyEnvPath ?? getLegacyEnvPath(env);

  let baseRaw = {};
  if (typeof configPath === "string" && configPath.length > 0 && fs.existsSync(configPath)) {
    const rawText = fs.readFileSync(configPath, "utf8");
    try {
      baseRaw = JSON.parse(rawText);
    } catch (err) {
      throw new Error(`Failed to parse config JSON at "${configPath}": ${err.message}`);
    }
    if (!isPlainObject(baseRaw)) {
      throw new Error(`Invalid Fusion Bridge configuration at "${configPath}": root must be an object.`);
    }
  } else if (
    typeof legacyEnvPath === "string" &&
    legacyEnvPath.length > 0 &&
    fs.existsSync(legacyEnvPath)
  ) {
    baseRaw = loadLegacyEnvConfig(legacyEnvPath);
  }

  const envMapped = mapFusionEnvToPartialConfig(env);
  const mergedRaw = finalizePartialEnvConfig(envMapped, baseRaw);

  const validation = validateConfig(mergedRaw);
  if (!validation.ok) {
    throw new Error(`Invalid Fusion Bridge configuration: ${validation.errors.join(" ")}`);
  }

  const stderrImpl = options.stderr === undefined ? process.stderr : options.stderr;
  if (stderrImpl && typeof stderrImpl.write === "function") {
    for (const rec of getConfigSkippedFreeSlots(validation.config)) {
      if (rec.enabled && rec.reason) {
        try {
          stderrImpl.write(`[fusion-bridge] Warning: ${rec.reason}\n`);
        } catch {
          // Ignore closed stderr stream.
        }
      }
    }
  }

  return validation.config;
}
