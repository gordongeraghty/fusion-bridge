import crypto from "node:crypto";
import { DEFAULT_CONFIG, getConfigSkippedFreeSlots } from "../contracts/config_schema.mjs";
import {
  detectCloudEnvKeys,
  parseLlamaModelsPreset,
  probeLocalEndpoints,
} from "../discovery/endpoints.mjs";
import { checkHardwareHeadroom, probeHardware } from "../discovery/hardware.mjs";
import { callLlm, estimateRequestCostUsd, resolveOpenAIReasoningPlan } from "../providers/llm_client.mjs";
import {
  defaultLocalManager,
  isLlamaServerBackend,
  isMagnitudeBackend,
  isOllamaBackend,
} from "../providers/local_manager.mjs";
import {
  deriveDispatchLatticeInput,
  evaluateAirlock,
  selectStrictestPolicyRepo,
} from "../safety/airlock.mjs";
import { wrapUntrustedContent } from "../safety/fence.mjs";
import { evaluateDispatchLattice } from "../safety/policy_lattice.mjs";
import { redactSensitiveContent } from "../safety/redact.mjs";
import { isLoopbackUrl } from "../safety/ssrf.mjs";
import { gradeRequestDifficulty } from "./difficulty.mjs";
import {
  capContextBudgetForBackend,
  estimatePayloadTokens,
  MAGNITUDE_MAX_INPUT_TOKENS,
  packRequestContext,
} from "./pack.mjs";
import {
  applyModelPolicyRedirects,
  DEFAULT_ROUTING_POLICY,
  getLocalRunawayTokenCeiling,
  isModelDisallowedByRepoPolicy,
  isModelDisqualifiedByPolicy,
} from "./routing_policy.mjs";

const TIER_ORDER = { fast: 0, deep: 1, frontier: 2 };
const COST_ORDER = { free: 0, low: 1, frontier: 2 };
const localGpuQueues = new WeakMap();

function resolveGpuCount(hardware) {
  const raw = hardware?.gpu_count ?? hardware?.gpuCount;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
    return raw;
  }
  return Array.isArray(hardware?.gpus) ? hardware.gpus.length : 1;
}

function resolveEffectiveRepoName({ reqRepoName, runtimeRepoName, configRepoName, serverRoot }) {
  const clean = (v) => (typeof v === "string" && v.trim() ? v.trim() : "");
  const strictestAnchor = selectStrictestPolicyRepo([serverRoot, runtimeRepoName, configRepoName]);
  const caller = clean(reqRepoName);
  if (strictestAnchor) {
    if (caller) {
      return selectStrictestPolicyRepo([strictestAnchor, caller]) || strictestAnchor;
    }
    return strictestAnchor;
  }
  return caller || clean(serverRoot) || clean(runtimeRepoName) || clean(configRepoName);
}

async function acquireSingleGpuTurn(inFlightLedger, signal) {
  const prev = localGpuQueues.get(inFlightLedger) || Promise.resolve();
  let releaseTurn;
  const current = new Promise((resolve) => {
    releaseTurn = resolve;
  });
  const chained = prev.then(() => current);
  localGpuQueues.set(inFlightLedger, chained);
  chained.then(() => {
    if (localGpuQueues.get(inFlightLedger) === chained) {
      localGpuQueues.delete(inFlightLedger);
    }
  });

  let aborted = false;
  let onAbort = null;
  try {
    if (signal?.aborted) {
      aborted = true;
      const e = new Error("Request cancelled");
      e.name = "AbortError";
      e.aborted = true;
      throw e;
    }
    if (signal) {
      await Promise.race([
        prev,
        new Promise((_, reject) => {
          onAbort = () => {
            aborted = true;
            const e = new Error("Request cancelled");
            e.name = "AbortError";
            e.aborted = true;
            reject(e);
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } else {
      await prev;
    }
    return () => {
      releaseTurn();
    };
  } catch (err) {
    if (aborted) {
      releaseTurn();
    }
    throw err;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
const MUSE_GLIMMER_RE = /muse[-_ ]?glimmer(?:[-_ ]?1\.5)?[-_ ]?30b/i;
const MUSE_GLIMMER_3BIT_RE = /iq2_s|iq3_xxs/i;
const MUSE_GLIMMER_IQ2_S_RE = /iq2_s/i;
const MUSE_GLIMMER_4BIT_RE = /(?:^|[-_.])(?:ud-)?i?q4_[a-z0-9_]+/i;
const MUSE_GLIMMER_IQ2_S_VRAM_MIB = 8694;
const MUSE_GLIMMER_4BIT_VRAM_MIB = 14950;
const MUSE_GLIMMER_IQ3_XXS_VRAM_MIB = 10763;
const QWEN4_CODING_RE = /qwen4[-_ ]?35b|thinkingcap[-_ ]?qwen4/i;
const QWEN_FAST_MOE_RE = /qwen4[-_ ]?35b|thinkingcap[-_ ]?qwen4|qwen3[-_ .]?(?:30b|35b|a3b)/i;
const GEMMA_MODEL_RE = /gemma[-_ ]?4/i;
const QWEN38_MODEL_RE = /qwen3\.8/i;

export function isMuseGlimmerModel(modelName) {
  return MUSE_GLIMMER_RE.test(String(modelName || ""));
}

export function isQwen4CodingModel(modelName) {
  return QWEN4_CODING_RE.test(String(modelName || ""));
}

export function isQwenFastMoeModel(modelName) {
  return isQwen4CodingModel(modelName) || QWEN_FAST_MOE_RE.test(String(modelName || ""));
}

export function isGemmaModel(modelName) {
  return GEMMA_MODEL_RE.test(String(modelName || ""));
}

export function isQwen38Model(modelName) {
  return QWEN38_MODEL_RE.test(String(modelName || ""));
}

export function isStrataBackend(backendCfg = {}) {
  const kind = String(backendCfg?.backend || backendCfg?.id || "").toLowerCase();
  if (kind === "strata") return true;
  try {
    const parsed = new URL(backendCfg?.base_url || "");
    return (
      isLoopbackUrl(backendCfg.base_url) &&
      parsed.port === "8080" &&
      /strata/i.test(
        `${backendCfg?.id || ""} ${backendCfg?.backend || ""} ${backendCfg?.label || ""} ${backendCfg?.name || ""}`
      )
    );
  } catch {
    return false;
  }
}

export function isNgramModOnlySpec(specType) {
  return String(specType || "").trim().toLowerCase() === "ngram-mod";
}

function costRank(tier) {
  return COST_ORDER[tier] ?? Number.MAX_SAFE_INTEGER;
}

/**
 * A model override is only honoured when it cannot raise spend above what the selected
 * candidate already passed the airlock and budget gates for: loopback local backends (always free),
 * the candidate's own model, or an eligible model configured on the same backend at an equal or
 * cheaper cost tier. Arbitrary model names on paid/cloud backends are rejected.
 *
 * @param {object} candidate
 * @param {string} override
 * @param {object[]} eligibleCandidates
 * @param {(url: string) => boolean} [isLoopbackFn]
 * @returns {boolean}
 */
export function isModelOverrideAuthorized(
  candidate,
  override,
  eligibleCandidates = [],
  isLoopbackFn = isLoopbackUrl
) {
  if (!candidate || typeof override !== "string" || override.length === 0) {
    return false;
  }
  if (candidate.locality === "local" && isLoopbackFn(candidate.base_url)) {
    return true;
  }
  if (override === candidate.model) {
    return true;
  }
  const ceiling = costRank(candidate.cost_tier);
  return eligibleCandidates.some(
    (c) =>
      c &&
      c.backend_id === candidate.backend_id &&
      c.model === override &&
      costRank(c.cost_tier) <= ceiling
  );
}
const VISION_MODEL_RE = /gemma4|llava|vision|vl|pixtral|minicpm-v|gpt-4|gpt-5|gpt-6|o[134]|claude-3|claude-4|claude-haiku|claude-sonnet|claude-opus|gemini/i;

function normalizeDiscoveredEndpoints(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object" && Array.isArray(raw.endpoints)) return raw.endpoints;
  return [];
}

/** True when the key a provider is set to use is present. That name can differ from the standard ones. */
export function isCloudKeyPresent(providerName, apiKeyEnv, cloudEnvKeys, env) {
  if (apiKeyEnv && typeof env?.[apiKeyEnv] === "string" && env[apiKeyEnv].trim().length > 0) {
    return true;
  }
  if (!cloudEnvKeys || typeof cloudEnvKeys !== "object") return false;
  if (cloudEnvKeys[providerName] === true) return true;
  if (cloudEnvKeys[providerName]?.present === true) return true;
  if (apiKeyEnv && cloudEnvKeys[apiKeyEnv] === true) return true;
  if (Array.isArray(cloudEnvKeys.presentKeys) && apiKeyEnv && cloudEnvKeys.presentKeys.includes(apiKeyEnv)) {
    return true;
  }
  return false;
}

function inferModalities(modelName, discoveredMeta, { provider = "", presetSection = null } = {}) {
  if (Array.isArray(discoveredMeta?.modalities) && discoveredMeta.modalities.length > 0) {
    return discoveredMeta.modalities;
  }
  if (provider === "llama-server" || provider === "llamacpp") {
    return presetSection?.mmproj_exists ? ["text", "image"] : ["text"];
  }
  if (VISION_MODEL_RE.test(String(modelName || ""))) {
    return ["text", "image"];
  }
  return ["text"];
}

/**
 * Normalizes configured + discovered local and cloud backends into capability descriptors.
 */
export function buildCandidateDescriptors({
  config = {},
  discoveredEndpoints = [],
  cloudEnvKeys = {},
  env = process.env,
  fsImpl,
  skipped = null,
} = {}) {
  const candidates = [];
  const skippedList = Array.isArray(skipped) ? skipped : [];
  const seenSkippedIds = new Set(skippedList.map((s) => s?.candidate_id).filter(Boolean));
  const recordSkipped = (rec) => {
    if (!rec || !rec.candidate_id || seenSkippedIds.has(rec.candidate_id)) return;
    seenSkippedIds.add(rec.candidate_id);
    skippedList.push(rec);
  };
  for (const rec of getConfigSkippedFreeSlots(config)) {
    const providerCfg = config.cloud_providers?.[rec.provider];
    if (providerCfg?.enabled === true) {
      recordSkipped({
        candidate_id: rec.candidate_id,
        provider: rec.provider,
        slot: rec.slot,
        code: rec.code || "FREE_ENTRY_SKIPPED_PAID_MODEL",
        reason: rec.reason,
      });
    }
  }
  const discoveredList = normalizeDiscoveredEndpoints(discoveredEndpoints);
  const discoveredById = new Map();
  for (const ep of discoveredList) {
    if (ep?.id) discoveredById.set(ep.id, ep);
    if (ep?.base_url) discoveredById.set(ep.base_url.replace(/\/+$/, ""), ep);
    if (ep?.baseUrl) discoveredById.set(ep.baseUrl.replace(/\/+$/, ""), ep);
  }

  const localBackends = Array.isArray(config.local_backends) ? config.local_backends : [];
  for (const backend of localBackends) {
    if (!backend || backend.enabled === false) continue;
    const baseUrl = String(backend.base_url || "").replace(/\/+$/, "");
    const probed = discoveredById.get(backend.id) || discoveredById.get(baseUrl) || null;
    const probedModels = Array.isArray(probed?.models) ? probed.models : [];
    const modelIds = probedModels
      .map((m) => (typeof m === "string" ? m : m?.id || m?.name))
      .filter(Boolean);
    const metaByModel = new Map();
    for (const m of probedModels) {
      if (m && typeof m === "object" && (m.id || m.name)) {
        metaByModel.set(m.id || m.name, m);
      }
    }

    const provider = isStrataBackend(backend)
      ? "strata"
      : isLlamaServerBackend(backend)
        ? "llama-server"
        : isOllamaBackend(backend)
          ? "ollama"
          : backend.backend || "openai";

    const preset =
      provider === "llama-server" && backend.llama_models_preset
        ? parseLlamaModelsPreset(backend.llama_models_preset, fsImpl ? { fsImpl } : undefined)
        : null;

    const fastModel = backend.fast_model || modelIds[0] || "";
    const deepModel = backend.deep_model || (modelIds.length > 1 ? modelIds[1] : modelIds[0]) || "";
    const baseCtx = Number(backend.num_ctx) || 32768;

    const addLocalCandidate = (tier, modelName, customCandidateId = null) => {
      if (!modelName) return;
      const meta = metaByModel.get(modelName);
      const presetSection = preset?.sections?.[modelName] ?? null;
      const isGlimmer = isMuseGlimmerModel(modelName);
      const isMagnitude = isMagnitudeBackend(backend);
      // Small/fast tier may have a smaller safe window if explicitly reported or configured
      const rawModelCtx =
        Number(meta?.context_window || meta?.contextLength) ||
        (tier === "fast" && backend.fast_context_window ? Number(backend.fast_context_window) : baseCtx);
      const modelCtx = isMagnitude
        ? Math.min(rawModelCtx, MAGNITUDE_MAX_INPUT_TOKENS)
        : rawModelCtx;

      const probedReachable = Boolean(
        probed && (probed.reachable ?? probed.ok ?? modelIds.length > 0)
      );

      const tierVram =
        tier === "fast"
          ? backend.fast_vram_mib ?? backend.vram_mib
          : backend.deep_vram_mib ?? backend.vram_mib;
      const defaultGlimmerVram = MUSE_GLIMMER_IQ2_S_RE.test(modelName)
        ? MUSE_GLIMMER_IQ2_S_VRAM_MIB
        : MUSE_GLIMMER_4BIT_RE.test(modelName)
          ? MUSE_GLIMMER_4BIT_VRAM_MIB
          : MUSE_GLIMMER_IQ3_XXS_VRAM_MIB;
      const resolvedVram =
        Number(tierVram ?? meta?.vram_mib) || (isGlimmer ? defaultGlimmerVram : undefined);
      const modalities = inferModalities(modelName, meta, { provider, presetSection });
      const specType = String(presetSection?.spec_type ?? meta?.spec_type ?? backend.spec_type ?? "").trim();
      const visionNote =
        meta?.vision_note ||
        (provider === "llama-server" && !modalities.includes("image") && VISION_MODEL_RE.test(modelName)
          ? presetSection?.mmproj
            ? "Configured mmproj file not found on disk."
            : "No mmproj projector configured in llama_models_preset."
          : undefined);

      candidates.push({
        candidate_id: customCandidateId || `${backend.id}:${tier}`,
        backend_id: backend.id,
        backend: backend.backend || provider,
        provider,
        base_url: baseUrl,
        api_key: "",
        model: modelName,
        fallback_model: tier === "deep" && fastModel && fastModel !== modelName ? fastModel : "",
        fallback_cost_tier: "free",
        modalities,
        ...(visionNote ? { vision_note: visionNote } : {}),
        locality: "local",
        cost_tier: "free",
        tier,
        context_window: modelCtx,
        vram_mib: resolvedVram,
        ...(specType ? { spec_type: specType } : {}),
        ...(isGlimmer ? { single_tool_per_turn: true } : {}),
        cpu_offload: Boolean(meta?.cpu_offload || presetSection?.cpu_offload),
        resident_in_vram: Boolean(meta?.resident_in_vram),
        reachable: probed ? probedReachable : true,
        probed_reachable: probedReachable,
        backendConfig: backend,
      });
    };

    if (fastModel) addLocalCandidate("fast", fastModel);
    if (deepModel && (deepModel !== fastModel || !fastModel)) {
      addLocalCandidate("deep", deepModel);
    } else if (fastModel && !deepModel) {
      addLocalCandidate("deep", fastModel);
    }

    const extraSourceIds =
      modelIds.length > 0 ? modelIds : Object.keys(preset?.sections || {});

    if (provider === "llama-server") {
      const extraDeepIds = new Set(
        extraSourceIds.filter((id) => isMuseGlimmerModel(id) && id !== deepModel && id !== fastModel)
      );
      for (const glimmerId of extraDeepIds) {
        addLocalCandidate("deep", glimmerId, `${backend.id}:deep:${glimmerId}`);
      }
    }

    if (provider === "llama-server" || provider === "strata") {
      const extraQwen4Ids = new Set(
        extraSourceIds.filter((id) => isQwenFastMoeModel(id) && id !== deepModel && id !== fastModel)
      );
      for (const qwen4Id of extraQwen4Ids) {
        addLocalCandidate("fast", qwen4Id, `${backend.id}:fast:${qwen4Id}`);
      }
    }
  }

  const cloudProviders = config.cloud_providers && typeof config.cloud_providers === "object"
    ? config.cloud_providers
    : {};

  for (const [providerName, def] of Object.entries(cloudProviders)) {
    if (!def || def.enabled !== true) continue;
    const apiKeyEnv = def.api_key_env || `${providerName.toUpperCase()}_API_KEY`;
    if (!isCloudKeyPresent(providerName, apiKeyEnv, cloudEnvKeys, env)) continue;

    const apiKey = env?.[apiKeyEnv] || "";
    const baseUrl = String(def.base_url || "").replace(/\/+$/, "");
    const providerCostTier = typeof def.cost_tier === "string" ? def.cost_tier : "low";
    const frontierCostTier =
      typeof def.frontier_cost_tier === "string"
        ? def.frontier_cost_tier
        : providerCostTier === "free"
          ? "free"
          : "frontier";
    const publicOnly =
      def.public_only !== undefined ? Boolean(def.public_only) : providerCostTier === "free";

    const deepRedirect = def.model
      ? applyModelPolicyRedirects(def.model, config.routing_policy)
      : { model: "", redirectedFrom: null };
    const frontierRedirect = def.frontier_model
      ? applyModelPolicyRedirects(def.frontier_model, config.routing_policy)
      : { model: "", redirectedFrom: null };

    // An entry marked "free" must never pay. Skip redirected slots with a warning instead of
    // dispatching the replacement model as paid.
    const deepSkipped = providerCostTier === "free" && Boolean(deepRedirect.redirectedFrom);
    const frontierSkipped = frontierCostTier === "free" && Boolean(frontierRedirect.redirectedFrom);
    if (deepSkipped) {
      recordSkipped({
        candidate_id: `${providerName}:deep`,
        provider: providerName,
        slot: "model",
        code: "FREE_ENTRY_SKIPPED_PAID_MODEL",
        reason: `Skipping cloud_providers.${providerName}.model ("${deepRedirect.redirectedFrom}"): entry is marked "free", so retired-model redirect to "${deepRedirect.model}" will not be dispatched as paid.`,
      });
    }
    if (frontierSkipped) {
      recordSkipped({
        candidate_id: `${providerName}:frontier`,
        provider: providerName,
        slot: "frontier_model",
        code: "FREE_ENTRY_SKIPPED_PAID_MODEL",
        reason: `Skipping cloud_providers.${providerName}.frontier_model ("${frontierRedirect.redirectedFrom}"): entry is marked "free", so retired-model redirect to "${frontierRedirect.model}" will not be dispatched as paid.`,
      });
    }

    const effectiveDeepCostTier = providerCostTier;
    const effectiveFrontierCostTier = frontierCostTier;

    if (def.model && !deepSkipped) {
      const redirectedDeep = deepRedirect.model;
      const redirectedFrontier = frontierRedirect.model;
      const canFallbackToFrontier =
        !frontierSkipped &&
        redirectedFrontier &&
        redirectedFrontier !== redirectedDeep &&
        costRank(effectiveFrontierCostTier) <= costRank(effectiveDeepCostTier);
      candidates.push({
        candidate_id: `${providerName}:deep`,
        backend_id: providerName,
        backend: providerName,
        provider: providerName,
        base_url: baseUrl,
        api_key: apiKey,
        api_key_env: apiKeyEnv,
        model: redirectedDeep,
        fallback_model: canFallbackToFrontier ? redirectedFrontier : "",
        fallback_cost_tier: canFallbackToFrontier ? effectiveFrontierCostTier : "",
        modalities: inferModalities(redirectedDeep),
        locality: "cloud",
        cost_tier: effectiveDeepCostTier,
        public_only: publicOnly,
        data_retention: def.data_retention ?? (publicOnly ? "trains_or_logs" : "no_training"),
        enforce_zdr: Boolean(def.enforce_zdr),
        tier: "deep",
        context_window: Number(def.context_window) || 128000,
        reachable: true,
      });
    }

    if (def.frontier_model && !frontierSkipped) {
      const redirectedDeep = deepRedirect.model;
      const redirectedFrontier = frontierRedirect.model;
      const canFallbackToDeep =
        !deepSkipped &&
        redirectedDeep &&
        redirectedDeep !== redirectedFrontier &&
        costRank(effectiveDeepCostTier) <= costRank(effectiveFrontierCostTier);
      candidates.push({
        candidate_id: `${providerName}:frontier`,
        backend_id: providerName,
        backend: providerName,
        provider: providerName,
        base_url: baseUrl,
        api_key: apiKey,
        api_key_env: apiKeyEnv,
        model: redirectedFrontier,
        fallback_model: canFallbackToDeep ? redirectedDeep : "",
        fallback_cost_tier: canFallbackToDeep ? effectiveDeepCostTier : "",
        modalities: inferModalities(redirectedFrontier),
        locality: "cloud",
        cost_tier: effectiveFrontierCostTier,
        public_only: publicOnly,
        data_retention: def.data_retention ?? (publicOnly ? "trains_or_logs" : "no_training"),
        enforce_zdr: Boolean(def.enforce_zdr),
        tier: "frontier",
        context_window: Number(def.frontier_context_window || def.context_window) || 200000,
        reachable: true,
      });
    }
  }

  return candidates;
}

/**
 * Layer-1 hard deterministic candidate filtering (privacy, budget, secrets, modality, VRAM, circuit breaker).
 */
export function filterEligibleCandidates({
  candidates = [],
  requiredModality = "text",
  hasImages = false,
  confidentialityTier = "internal",
  secretDetected = false,
  estimatedInputChars = 0,
  maxTokens,
  maxCostUsd,
  targetLocality = "auto",
  requestedBackendId = null,
  config = {},
  noQwen,
  disallowModelFamilies,
  hardware = null,
  ledger = null,
  inFlightLedger = null,
  localManager = null,
  repoName,
  dataClass,
  integrity,
  routeTier,
  env = process.env,
  deps = {},
} = {}) {
  const airlockImpl = deps.evaluateAirlock || evaluateAirlock;
  const headroomImpl = deps.checkHardwareHeadroom || checkHardwareHeadroom;
  const effectiveNoQwen =
    noQwen !== undefined ? Boolean(noQwen) : Boolean(config.no_qwen);
  const effectiveDisallowFamilies = disallowModelFamilies;
  const managedState =
    typeof localManager?.getManagedState === "function"
      ? localManager.getManagedState()
      : null;
  const managedEntries =
    managedState && typeof managedState === "object" ? Object.values(managedState) : [];

  const effectiveMaxCost =
    typeof maxCostUsd === "number" && Number.isFinite(maxCostUsd)
      ? Math.min(config.max_cost_usd ?? 0, maxCostUsd)
      : (config.max_cost_usd ?? 0);

  const effectiveConfig = {
    ...config,
    max_cost_usd: effectiveMaxCost,
  };

  const eligible = [];
  const rejected = [];
  let secretBlocked = false;

  for (const candidate of candidates) {
    if (requestedBackendId && candidate.backend_id !== requestedBackendId && candidate.candidate_id !== requestedBackendId) {
      rejected.push({ candidate_id: candidate.candidate_id, reason: `Does not match requested backend "${requestedBackendId}".`, code: "BACKEND_FILTER" });
      continue;
    }

    if (targetLocality === "local" && candidate.locality !== "local") {
      rejected.push({ candidate_id: candidate.candidate_id, reason: 'Target locality restricted to "local".', code: "LOCALITY_FILTER" });
      continue;
    }
    if (targetLocality === "cloud" && candidate.locality !== "cloud") {
      rejected.push({ candidate_id: candidate.candidate_id, reason: 'Target locality restricted to "cloud".', code: "LOCALITY_FILTER" });
      continue;
    }

    const estPayloadTokens = Math.ceil(Math.max(0, Number(estimatedInputChars) || 0) / 4);
    const repoDisallowed = isModelDisallowedByRepoPolicy(candidate.model, {
      noQwen: effectiveNoQwen,
      disallowFamilies: effectiveDisallowFamilies,
    });
    if (repoDisallowed.disallowed) {
      rejected.push({
        candidate_id: candidate.candidate_id,
        reason: repoDisallowed.reason,
        code: repoDisallowed.code,
      });
      continue;
    }
    const policyDisq = isModelDisqualifiedByPolicy(candidate.model, estPayloadTokens, config.routing_policy);
    if (policyDisq.disqualified) {
      rejected.push({ candidate_id: candidate.candidate_id, reason: policyDisq.reason, code: policyDisq.code });
      continue;
    }

    const modalities = Array.isArray(candidate.modalities) ? candidate.modalities : ["text"];
    if (!modalities.includes(requiredModality)) {
      rejected.push({
        candidate_id: candidate.candidate_id,
        reason: `Candidate does not support required modality "${requiredModality}".`,
        code: "MODALITY_UNSUPPORTED",
      });
      continue;
    }

    if (ledger && typeof ledger.isCircuitOpen === "function") {
      const circuit = ledger.isCircuitOpen(candidate.backend_id, Date.now(), { model: candidate.model });
      const modelCool =
        typeof ledger.isModelCooledDown === "function"
          ? ledger.isModelCooledDown(candidate.backend_id, candidate.model)
          : { open: false };
      if (circuit.open || modelCool.open) {
        const remainingMs = circuit.open ? circuit.cooldownRemainingMs : modelCool.cooldownRemainingMs;
        rejected.push({
          candidate_id: candidate.candidate_id,
          reason: `Circuit breaker / cooldown open for "${candidate.backend_id}" (${Math.ceil(remainingMs / 1000)}s remaining).`,
          code: "CIRCUIT_BREAKER_OPEN",
        });
        continue;
      }
    }

    const estimatedCostUsd = estimateRequestCostUsd({
      locality: candidate.locality,
      costTier: candidate.cost_tier,
      inputChars: estimatedInputChars,
      maxTokens,
    });

    const inflightSnap =
      inFlightLedger && typeof inFlightLedger.snapshot === "function"
        ? inFlightLedger.snapshot()
        : null;
    const gpuCount = resolveGpuCount(hardware);
    const globalMaxBudgetUsd =
      typeof config.max_cost_usd === "number" && Number.isFinite(config.max_cost_usd)
        ? config.max_cost_usd
        : 0;
    const airlock = airlockImpl({
      targetUrl: candidate.base_url,
      locality: candidate.locality,
      costTier: candidate.cost_tier,
      estimatedCostUsd,
      confidentialityTier,
      secretDetected,
      publicOnly: Boolean(candidate.public_only),
      dataRetention: candidate.data_retention ?? null,
      enforceZdr: Boolean(candidate.enforce_zdr),
      hasImages: Boolean(hasImages || requiredModality === "image"),
      config: effectiveConfig,
      env,
      repoName,
      modelId: candidate.model,
      apiKeyEnv: candidate.api_key_env || "",
      dataClass,
      integrity,
      routeTier,
      gpuCount,
      inFlightRequests: inflightSnap?.inFlightLocal ?? 0,
      reservedInFlightUsd: inflightSnap?.reservedUsd ?? 0,
      maxBudgetUsd: globalMaxBudgetUsd,
    });

    if (!airlock?.allowed) {
      if (
        airlock?.code === "SECRET_EGRESS_BLOCKED" ||
        airlock?.code === "AIRLOCK_SECRET_DETECTED" ||
        (secretDetected && candidate.locality !== "local")
      ) {
        secretBlocked = true;
      }
      rejected.push({
        candidate_id: candidate.candidate_id,
        reason: airlock?.reason || "Blocked by Layer-1 airlock.",
        code: airlock?.code || "AIRLOCK_BLOCKED",
      });
      continue;
    }

    let isManagedRunning = false;
    if (candidate.locality === "local") {
      if (hardware?.power_source === "battery") {
        const batteryPolicy = config?.on_battery_policy || "allow";
        if (batteryPolicy === "block_local") {
          rejected.push({
            candidate_id: candidate.candidate_id,
            reason: 'Local inference blocked while on battery (on_battery_policy="block_local").',
            code: "BATTERY_POLICY_BLOCKED",
          });
          continue;
        }
        if (batteryPolicy === "fast_only" && candidate.tier !== "fast") {
          rejected.push({
            candidate_id: candidate.candidate_id,
            reason: 'Non-fast local tier blocked while on battery (on_battery_policy="fast_only").',
            code: "BATTERY_POLICY_BLOCKED",
          });
          continue;
        }
      }

      const normalizedCandidateUrl = String(candidate.base_url || "").replace(/\/+$/, "");
      isManagedRunning = managedEntries.some((entry) => {
        if (!entry || typeof entry !== "object") return false;
        const entryId = entry.backendId ?? entry.backend_id;
        const entryUrl = String(entry.baseUrl ?? entry.base_url ?? "").replace(/\/+$/, "");
        const matchesId = Boolean(candidate.backend_id && entryId === candidate.backend_id);
        const matchesUrl = Boolean(normalizedCandidateUrl && entryUrl && entryUrl === normalizedCandidateUrl);
        return (
          (matchesId || matchesUrl) &&
          (entry.running === true || (entry.activeCalls ?? entry.active_calls ?? 0) > 0)
        );
      });

      const headroom = headroomImpl(hardware, config, {
        requiredVramMib: candidate.vram_mib,
        modelResident: Boolean(candidate.resident_in_vram),
        cpuOffload: Boolean(candidate.cpu_offload),
        serverAlreadyHot: Boolean(candidate.reachable || isManagedRunning),
        managedServerActive: isManagedRunning,
        singleModelSwap:
          isManagedRunning &&
          isLlamaServerBackend(candidate.backendConfig || candidate) &&
          Number(candidate.backendConfig?.llama_models_max ?? 1) === 1,
      });
      if (headroom && headroom.ok === false) {
        rejected.push({
          candidate_id: candidate.candidate_id,
          reason: headroom.reason || "Insufficient local GPU/VRAM headroom.",
          code: "HARDWARE_HEADROOM",
        });
        continue;
      }
    }

    eligible.push({
      ...candidate,
      reachable: Boolean(candidate.reachable || isManagedRunning),
      estimatedCostUsd,
    });
  }

  return { eligible, rejected, secretBlocked };
}

/**
 * Small-tier context-floor guard: checks if payload exceeds the safe window of the requested tier
 * and automatically bumps the starting tier BEFORE dispatch.
 */
export function applyContextFloorGuard({
  requestedTier = "auto",
  eligibleCandidates = [],
  payloadTokens = 0,
  safeWindowRatio = 0.75,
} = {}) {
  const initialTier = requestedTier === "auto" ? "fast" : requestedTier;
  const tierSequence = ["fast", "deep", "frontier"];
  const startIdx = Math.max(0, tierSequence.indexOf(initialTier));

  const tierFits = (tierName) => {
    const inTier = eligibleCandidates.filter((c) => c.tier === tierName);
    if (inTier.length === 0) return { hasTier: false, fits: false, maxSafeTokens: 0 };
    const maxSafeTokens = Math.max(
      ...inTier.map((c) => Math.floor((Number(c.context_window) || 8192) * safeWindowRatio))
    );
    return { hasTier: true, fits: payloadTokens <= maxSafeTokens, maxSafeTokens };
  };

  const initialCheck = tierFits(initialTier);
  if (!initialCheck.hasTier) {
    // Pick lowest available tier that exists (preferring one that fits)
    for (let i = startIdx; i < tierSequence.length; i += 1) {
      const check = tierFits(tierSequence[i]);
      if (check.hasTier && check.fits) {
        return {
          effectiveTier: tierSequence[i],
          contextFloorBumped: false,
          bumpedFromTier: null,
          bumpReason: null,
        };
      }
    }
    const firstAvailable = eligibleCandidates[0]?.tier || initialTier;
    return {
      effectiveTier: firstAvailable,
      contextFloorBumped: false,
      bumpedFromTier: null,
      bumpReason: null,
    };
  }

  if (initialCheck.fits) {
    return {
      effectiveTier: initialTier,
      contextFloorBumped: false,
      bumpedFromTier: null,
      bumpReason: null,
    };
  }

  // Payload exceeds current tier's safe context window -> bump up to first higher tier that fits
  for (let i = startIdx + 1; i < tierSequence.length; i += 1) {
    const nextTier = tierSequence[i];
    const check = tierFits(nextTier);
    if (check.hasTier && check.fits) {
      return {
        effectiveTier: nextTier,
        contextFloorBumped: true,
        bumpedFromTier: initialTier,
        bumpReason: `Payload (~${payloadTokens} tokens) exceeded ${initialTier} safe window (${initialCheck.maxSafeTokens} tokens); auto-bumped to ${nextTier}.`,
      };
    }
  }

  // Even if no higher tier fully fits without packing, still bump to the largest available higher tier
  const higherCandidates = eligibleCandidates
    .filter((c) => (TIER_ORDER[c.tier] ?? 0) > (TIER_ORDER[initialTier] ?? 0))
    .sort((a, b) => (b.context_window || 0) - (a.context_window || 0));

  if (higherCandidates.length > 0) {
    const bestHigher = higherCandidates[0];
    return {
      effectiveTier: bestHigher.tier,
      contextFloorBumped: true,
      bumpedFromTier: initialTier,
      bumpReason: `Payload (~${payloadTokens} tokens) exceeded ${initialTier} safe window (${initialCheck.maxSafeTokens} tokens); auto-bumped to ${bestHigher.tier} (context packing will also apply).`,
    };
  }

  return {
    effectiveTier: initialTier,
    contextFloorBumped: false,
    bumpedFromTier: null,
    bumpReason: null,
  };
}

function matchesRoleBinding(candidate, binding) {
  if (!candidate || !binding || typeof binding !== "object") return false;
  if (binding.backend_id && candidate.backend_id !== binding.backend_id) {
    return false;
  }
  if (binding.model && candidate.model !== binding.model) {
    return false;
  }
  return Boolean(binding.backend_id || binding.model);
}

/**
 * Resolves the optional role binding for a routed request (applied only after Layer-1 gates).
 */
export function resolveRolePreference({ toolName = "fusion_delegate", effectiveTier = "fast", roles = null } = {}) {
  if (!roles || typeof roles !== "object") {
    return { roleName: null, roleBinding: null, fallbackBinding: null };
  }
  const fallbackBinding =
    roles.fallback && typeof roles.fallback === "object" ? roles.fallback : null;

  if (toolName === "fusion_critique" && roles.critique && typeof roles.critique === "object") {
    return { roleName: "critique", roleBinding: roles.critique, fallbackBinding };
  }
  if (roles[effectiveTier] && typeof roles[effectiveTier] === "object") {
    return { roleName: effectiveTier, roleBinding: roles[effectiveTier], fallbackBinding };
  }
  return { roleName: null, roleBinding: null, fallbackBinding };
}

/**
 * Orders eligible candidates cheap-first starting from effectiveTier for escalation ladder dispatch.
 */
export function buildEscalationPlan(
  eligibleCandidates,
  effectiveTier,
  {
    escalate = false,
    maxEscalations = 2,
    preferCloud = false,
    roleBinding = null,
    fallbackBinding = null,
    hasJsonTools = false,
    hasImages = false,
    noQwen = false,
    toolName = "fusion_delegate",
    isCodeOrToolWorkload = false,
    preferMuseGlimmer = false,
    avoidModel = "",
  } = {}
) {
  const minRank = TIER_ORDER[effectiveTier] ?? 0;

  // Prefer candidates at or above effectiveTier; fallback to any eligible if none >= effectiveTier
  let pool = eligibleCandidates.filter((c) => (TIER_ORDER[c.tier] ?? 0) >= minRank);
  if (pool.length === 0) {
    pool = [...eligibleCandidates];
  }
  if (preferMuseGlimmer) {
    for (const c of eligibleCandidates) {
      if (c?.locality === "local" && isMuseGlimmerModel(c.model) && !pool.includes(c)) {
        pool.push(c);
      }
    }
  }

  const toolSpecRank = (c) => {
    const spec = String(c?.spec_type || "").trim().toLowerCase();
    if (spec === "draft-mtp") return 0;
    if (!isNgramModOnlySpec(spec)) return 1;
    return 2;
  };

  const isCritiqueOrDeepText =
    (toolName === "fusion_critique" && effectiveTier !== "fast") ||
    (effectiveTier === "deep" && !hasImages && !hasJsonTools);

  const localWorkloadRank = (c) => {
    const model = String(c?.model || "");
    const hasVision = Array.isArray(c?.modalities) && c.modalities.includes("image");
    if (noQwen === true) {
      if (toolName === "fusion_critique" || effectiveTier === "deep") {
        if (isMuseGlimmerModel(model)) return 0;
        if (isGemmaModel(model)) return 1;
        return 2;
      }
      if (isGemmaModel(model)) return 0;
      return 1;
    }
    // X: multimodal / vision requests prefer Gemma 4 with image modality
    if (hasImages) {
      if (isGemmaModel(model) && hasVision) return 0;
      if (hasVision) return 1;
      return 2;
    }
    // Fast-tier text-only requests (including ClaimCheck Call 1) prefer Qwen4 / Qwen3 MoE ahead of Gemma 4
    if (effectiveTier === "fast" && !hasImages) {
      if (isQwenFastMoeModel(model)) return 0;
      if (isQwen38Model(model)) return 1;
      if (isMuseGlimmerModel(model)) return 2;
      if (isGemmaModel(model)) return 4;
      return 3;
    }
    // Z: critique or deep non-vision non-tool runs prefer 3-bit Muse Glimmer; Qwen3.8 and non-3-bit Glimmer tie to preserve natural order
    if (isCritiqueOrDeepText) {
      if (isMuseGlimmerModel(model) && MUSE_GLIMMER_3BIT_RE.test(model)) return 0;
      if (isQwen38Model(model) || isMuseGlimmerModel(model)) return 1;
      if (isQwenFastMoeModel(model)) return 3;
      if (isGemmaModel(model)) return 5;
      return 4;
    }
    // Y: coding or JSON-tool workloads prefer Qwen4 / Qwen3 MoE
    if (isCodeOrToolWorkload || hasJsonTools) {
      if (isQwenFastMoeModel(model)) return 0;
      if (isQwen38Model(model)) return 1;
      if (isMuseGlimmerModel(model)) return 2;
      if (isGemmaModel(model)) return 4;
      return 3;
    }
    return 0;
  };

  const trimmedAvoidModel = typeof avoidModel === "string" ? avoidModel.trim() : "";
  pool.sort((a, b) => {
    if (preferMuseGlimmer) {
      const aGlim = a?.locality === "local" && isMuseGlimmerModel(a.model) ? 0 : 1;
      const bGlim = b?.locality === "local" && isMuseGlimmerModel(b.model) ? 0 : 1;
      if (aGlim !== bGlim) return aGlim - bGlim;
    }
    const aRole = matchesRoleBinding(a, roleBinding) ? 0 : 1;
    const bRole = matchesRoleBinding(b, roleBinding) ? 0 : 1;
    if (aRole !== bRole) return aRole - bRole;
    const aFb = matchesRoleBinding(a, fallbackBinding) ? 0 : 1;
    const bFb = matchesRoleBinding(b, fallbackBinding) ? 0 : 1;
    if (aFb !== bFb && aRole === 1 && bRole === 1) return aFb - bFb;
    const tierDiff = (TIER_ORDER[a.tier] ?? 0) - (TIER_ORDER[b.tier] ?? 0);
    if (tierDiff !== 0) return tierDiff;
    if (preferCloud && a.locality !== b.locality) {
      return a.locality === "cloud" ? -1 : 1;
    }
    const costDiff = (COST_ORDER[a.cost_tier] ?? 0) - (COST_ORDER[b.cost_tier] ?? 0);
    if (costDiff !== 0) return costDiff;
    // Prefer local over cloud when tied
    if (a.locality !== b.locality) return a.locality === "local" ? -1 : 1;
    // Prefer reachable over unprobed
    if (Boolean(a.reachable) !== Boolean(b.reachable)) return a.reachable ? -1 : 1;
    if (trimmedAvoidModel) {
      const aSame = a.model === trimmedAvoidModel ? 1 : 0;
      const bSame = b.model === trimmedAvoidModel ? 1 : 0;
      if (aSame !== bSame) return aSame - bSame;
    }
    if (hasJsonTools) {
      const specDiff = toolSpecRank(a) - toolSpecRank(b);
      if (specDiff !== 0) return specDiff;
    }
    if (a.locality === "local" && b.locality === "local") {
      const workloadDiff = localWorkloadRank(a) - localWorkloadRank(b);
      if (workloadDiff !== 0) return workloadDiff;
    }
    return 0;
  });

  if (!escalate) {
    return pool.slice(0, 1);
  }

  const cappedHops = Math.max(0, Math.floor(Number(maxEscalations) || 0));
  return pool.slice(0, 1 + cappedHops);
}

function isTransientTransportError(err) {
  if (!err) return false;
  if (err.status === 429 || err.status === 502 || err.status === 503 || err.status === 504) {
    return true;
  }
  if (err.code === "LLM_TIMEOUT" || err.name === "TimeoutError") {
    return true;
  }
  const msg = typeof err.message === "string" ? err.message : "";
  return /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(msg);
}

/**
 * End-to-end routed inference call:
 * - Secret scan + Layer-1 candidate filtering (airlock, budget, modality, VRAM, circuit breaker)
 * - Small-tier context-floor guard (pre-dispatch auto-bump)
 * - Smart context packing (G4) when payload exceeds candidate window
 * - Two-way indirect prompt-injection fencing (G8)
 * - Cheap-first escalation ladder with hard max_escalations cap
 * - Ledger recording & provenance fields
 */
export async function routeAndExecute(request, runtime = {}) {
  const {
    toolName = "fusion_delegate",
    systemPrompt = "",
    task = "",
    content = "",
    context = "",
    images = [],
    modality = "text",
    tier = "auto",
    confidentiality = "internal",
    escalate = false,
    maxEscalations,
    maxCostUsd,
    maxTokens,
    geminiCacheControlMode = null,
    thinkingLevel = null,
    reasoningEffort = null,
    targetLocality = "auto",
    backendId = null,
    modelOverride = null,
    temperature = 0.1,
    responseFormat = null,
    filePathsCount = 0,
    filePaths = [],
    untrustedPromptCues = 0,
    noQwen: reqNoQwen,
    disallowModelFamilies: reqDisallowFamilies,
    repoName: reqRepoName,
    dataClass: reqDataClass,
    integrity: reqIntegrity,
    routeTier: reqRouteTier,
    isCodeOrToolWorkload: reqIsCodeOrToolWorkload,
    preferMuseGlimmer = false,
    avoidModel = "",
    accept = "",
    constraints = [],
    lenses = [],
    tools = null,
    hasJsonTools: rawHasJsonTools = false,
    forceSecretDetected = false,
    sessionId = null,
    offloadedFileBytes = 0,
    taskLabel = null,
    shouldEscalate = null,
    signal = null,
    onProgress = null,
  } = request;

  const {
    config = {},
    ledger = null,
    inFlightLedger = null,
    localManager = defaultLocalManager,
    hardware: providedHardware = null,
    discoveredEndpoints: providedEndpoints = null,
    cloudEnvKeys: providedCloudKeys = null,
    env = process.env,
    deps = {},
  } = runtime;

  const effectiveRepoName = resolveEffectiveRepoName({
    reqRepoName,
    runtimeRepoName: runtime.repoName,
    configRepoName: config.repo_name,
    serverRoot: runtime.repoRoot ?? runtime.pathGuardOptions?.baseDir ?? "",
  });

  const effectiveNoQwen =
    reqNoQwen !== undefined ? Boolean(reqNoQwen) : Boolean(config.no_qwen);
  const rankNoQwen =
    effectiveNoQwen || /research_projects/i.test(effectiveRepoName);

  const activeSessionId = sessionId ?? runtime.sessionId ?? null;
  const redactImpl = deps.redactSensitiveContent || redactSensitiveContent;
  const wrapImpl = deps.wrapUntrustedContent || wrapUntrustedContent;
  const isLoopbackImpl = deps.isLoopbackUrl || isLoopbackUrl;
  const callLlmImpl = deps.callLlm || callLlm;
  const probeHwImpl = deps.probeHardware || probeHardware;
  const probeEpImpl = deps.probeLocalEndpoints || probeLocalEndpoints;
  const detectKeysImpl = deps.detectCloudEnvKeys || detectCloudEnvKeys;

  const hasImages = Array.isArray(images) && images.length > 0;
  const requiredModality =
    hasImages || modality === "image" ? "image" : "text";

  // Always scan outbound text (including systemPrompt) for secrets so Layer-1 airlock has deterministic signal
  const systemPromptScan = redactImpl(String(systemPrompt || ""));
  const taskScan = redactImpl(String(task || ""));
  const contentScan = redactImpl(String(content || ""));
  const contextScan = redactImpl(String(context || ""));
  const secretDetected = Boolean(
    forceSecretDetected ||
      systemPromptScan.secretDetected ||
      taskScan.secretDetected ||
      contentScan.secretDetected ||
      contextScan.secretDetected
  );
  const totalRedactionsAvailable =
    (systemPromptScan.redactionsApplied || 0) +
    (taskScan.redactionsApplied || 0) +
    (contentScan.redactionsApplied || 0) +
    (contextScan.redactionsApplied || 0);

  const hasProvidedCandidates = Array.isArray(runtime.candidates) && runtime.candidates.length > 0;
  const hardware = providedHardware ?? (await probeHwImpl());
  const discoveredEndpoints = hasProvidedCandidates
    ? []
    : (providedEndpoints ?? (await probeEpImpl(config, { parentSignal: signal, env })));
  const cloudEnvKeys = hasProvidedCandidates ? {} : (providedCloudKeys ?? detectKeysImpl(env));

  const skippedFreeEntries = [];
  const allCandidates = hasProvidedCandidates
    ? runtime.candidates
    : buildCandidateDescriptors({ config, discoveredEndpoints, cloudEnvKeys, env, skipped: skippedFreeEntries });
  if (hasProvidedCandidates) {
    for (const rec of getConfigSkippedFreeSlots(config)) {
      if (config.cloud_providers?.[rec.provider]?.enabled === true) {
        skippedFreeEntries.push(rec);
      }
    }
  }
  const routeWarnings = [...new Set(skippedFreeEntries.map((s) => s.reason).filter(Boolean))];
  const stderrImpl = deps.stderr === undefined ? process.stderr : deps.stderr;
  if (routeWarnings.length > 0 && stderrImpl && typeof stderrImpl.write === "function") {
    for (const warningText of routeWarnings) {
      try {
        stderrImpl.write(`[fusion-bridge] Warning: ${warningText}\n`);
      } catch {
        // Ignore closed stderr stream.
      }
    }
  }

  const rawChars =
    String(systemPrompt || "").length +
    String(task || "").length +
    String(content || "").length +
    String(context || "").length;

  const { eligible, rejected, secretBlocked } = filterEligibleCandidates({
    candidates: allCandidates,
    requiredModality,
    hasImages,
    confidentialityTier: confidentiality,
    secretDetected,
    estimatedInputChars: rawChars,
    maxTokens,
    maxCostUsd,
    targetLocality,
    requestedBackendId: backendId,
    config,
    noQwen: reqNoQwen,
    disallowModelFamilies: reqDisallowFamilies,
    repoName: effectiveRepoName,
    dataClass: reqDataClass,
    integrity: reqIntegrity,
    routeTier: reqRouteTier,
    hardware,
    ledger,
    inFlightLedger,
    localManager,
    env,
    deps,
  });

  const combinedRejected = [
    ...skippedFreeEntries.map((s) => ({
      candidate_id: s.candidate_id,
      reason: s.reason,
      code: s.code || "FREE_ENTRY_SKIPPED_PAID_MODEL",
    })),
    ...rejected,
  ];

  if (eligible.length === 0) {
    const latticeDenied = combinedRejected.find(
      (r) => typeof r?.code === "string" && r.code.startsWith("DENY_")
    );
    const nonFilterRejects = combinedRejected.filter(
      (r) => r?.code !== "BACKEND_FILTER" && r?.code !== "LOCALITY_FILTER"
    );
    const errorCode = secretBlocked
      ? "AIRLOCK_SECRET_DETECTED"
      : latticeDenied &&
          nonFilterRejects.length > 0 &&
          nonFilterRejects.every((r) => typeof r?.code === "string" && r.code.startsWith("DENY_"))
        ? latticeDenied.code
        : "NO_ELIGIBLE_CANDIDATE";
    if (ledger) {
      ledger.recordEvent({
        tool: toolName,
        session_id: activeSessionId,
        backend_id: backendId || "none",
        model: modelOverride || "none",
        locality: targetLocality === "cloud" ? "cloud" : "local",
        tier: tier === "auto" ? "fast" : tier,
        offloaded_file_bytes: offloadedFileBytes,
        task_label: taskLabel,
        ok: false,
        error_code: errorCode,
        secret_detected: secretDetected,
        secret_blocked: secretBlocked,
      });
    }
    const reasons = combinedRejected.map((r) => `${r.candidate_id}: ${r.reason}`).join("; ");
    const err = new Error(
      `No eligible backend passed Layer-1 gates${reasons ? ` (${reasons})` : "."}`
    );
    err.code = errorCode;
    err.rejected = combinedRejected;
    err.secretDetected = secretDetected;
    err.secretBlocked = secretBlocked;
    if (routeWarnings.length > 0) {
      err.warnings = routeWarnings;
    }
    throw err;
  }

  // Apply deterministic structural + telemetry difficulty grading (for tier === "auto"), then Context-Floor Guard
  const payloadTokens = estimatePayloadTokens({ task, content, context, images });
  const difficulty = gradeRequestDifficulty({
    toolName,
    requestedTier: tier,
    eligibleCandidates: eligible,
    payloadTokens,
    content,
    filePathsCount,
    filePaths,
    untrustedPromptCues,
    routingPolicy: config.routing_policy || DEFAULT_ROUTING_POLICY,
    accept,
    constraints,
    lenses,
    hasImages,
    ledger,
  });
  const floorDecision = applyContextFloorGuard({
    requestedTier: difficulty.recommendedTier,
    eligibleCandidates: eligible,
    payloadTokens,
  });
  const routingReason = floorDecision.contextFloorBumped
    ? `${difficulty.routingReason}+context_floor(${floorDecision.bumpedFromTier}->${floorDecision.effectiveTier})`
    : difficulty.routingReason;

  const configMaxEscalations = config.max_escalations ?? 2;
  const effectiveMaxEscalations =
    typeof maxEscalations === "number" && Number.isFinite(maxEscalations)
      ? Math.min(Math.max(0, Math.floor(maxEscalations)), configMaxEscalations)
      : configMaxEscalations;

  const allowEscalation = Boolean(escalate);
  const preferCloudOnBattery =
    hardware?.power_source === "battery" && config?.on_battery_policy === "prefer_cloud";
  const hasExplicitPin = Boolean(backendId || modelOverride);
  const { roleName, roleBinding, fallbackBinding } = hasExplicitPin
    ? { roleName: null, roleBinding: null, fallbackBinding: null }
    : resolveRolePreference({
        toolName,
        effectiveTier: floorDecision.effectiveTier,
        roles: config.roles,
      });
  const hasJsonTools = Boolean(rawHasJsonTools || (Array.isArray(tools) && tools.length > 0));
  const isCodeOrToolWorkload = Boolean(
    reqIsCodeOrToolWorkload !== undefined
      ? reqIsCodeOrToolWorkload
      : hasJsonTools ||
        (Array.isArray(filePaths) && filePaths.length > 0) ||
        /^diff --git\s+/m.test(String(content || ""))
  );
  const plan = buildEscalationPlan(eligible, floorDecision.effectiveTier, {
    escalate: allowEscalation,
    maxEscalations: effectiveMaxEscalations,
    preferCloud: preferCloudOnBattery,
    roleBinding,
    fallbackBinding,
    hasJsonTools,
    hasImages,
    noQwen: rankNoQwen,
    toolName,
    isCodeOrToolWorkload,
    preferMuseGlimmer,
    avoidModel,
  });

  // When modelOverride names an eligible candidate, promote it to the front so its configured tier label is preserved
  const trimmedModelOverride = typeof modelOverride === "string" ? modelOverride.trim() : "";
  if (trimmedModelOverride && plan[0]?.model !== trimmedModelOverride) {
    const overrideMatches = eligible.filter(
      (c) =>
        c.model === trimmedModelOverride &&
        (!backendId || c.backend_id === backendId || c.candidate_id === backendId)
    );
    const matchedOverride =
      overrideMatches.find((c) => c.tier === floorDecision.effectiveTier) ||
      overrideMatches.find((c) => c.tier === tier) ||
      overrideMatches[0];
    if (matchedOverride) {
      const rest = plan.filter((c) => c.candidate_id !== matchedOverride.candidate_id);
      plan.length = 0;
      plan.push(matchedOverride, ...rest);
    }
  }

  // Safe transient transport failover peers (same locality, non-increasing cost_tier) when escalate=false
  const primaryCandidate = plan[0];
  const routingReasonWithRole =
    roleName && matchesRoleBinding(primaryCandidate, roleBinding)
      ? `${routingReason}+role:${roleName}`
      : routingReason;
  const transportFailoverPeers =
    !allowEscalation && primaryCandidate && effectiveMaxEscalations > 0
      ? buildEscalationPlan(eligible, floorDecision.effectiveTier, {
          escalate: true,
          maxEscalations: effectiveMaxEscalations,
          preferCloud: preferCloudOnBattery,
          roleBinding,
          fallbackBinding,
          hasJsonTools,
          hasImages,
          noQwen: rankNoQwen,
          toolName,
          isCodeOrToolWorkload,
        })
          .slice(1)
          .filter(
            (peer) =>
              peer.locality === primaryCandidate.locality &&
              (COST_ORDER[peer.cost_tier] ?? Number.MAX_SAFE_INTEGER) <=
                (COST_ORDER[primaryCandidate.cost_tier] ?? 0)
          )
      : [];
  let transportFailoverExpanded = false;

  const effectiveMaxCost =
    typeof maxCostUsd === "number" && Number.isFinite(maxCostUsd)
      ? Math.min(config.max_cost_usd ?? 0, maxCostUsd)
      : (config.max_cost_usd ?? 0);

  const escalationChain = [];
  let lastError = null;
  let lastResult = null;
  let lastCandidate = null;
  let lastPackedMeta = { packed: false, droppedFiles: [], keptFiles: [] };
  let redactionsApplied = 0;
  let cumulativeEstimatedCostUsd = 0;

  for (let attemptIdx = 0; attemptIdx < plan.length; attemptIdx += 1) {
    if (signal?.aborted) {
      const abortErr = new Error("Request cancelled");
      abortErr.name = "AbortError";
      abortErr.aborted = true;
      throw abortErr;
    }

    const candidate = plan[attemptIdx];
    const overrideRequested =
      attemptIdx === 0 && typeof modelOverride === "string" && modelOverride.trim().length > 0;
    if (
      overrideRequested &&
      !isModelOverrideAuthorized(candidate, modelOverride.trim(), eligible, isLoopbackImpl)
    ) {
      const overrideErr = new Error(
        `Model override "${modelOverride.trim()}" is not authorized for backend "${candidate.backend_id}" ` +
          `(cost_tier="${candidate.cost_tier}"). Configure it for this backend or pick a backend whose ` +
          "cost tier and budget allow it."
      );
      overrideErr.code = "MODEL_OVERRIDE_NOT_AUTHORIZED";
      throw overrideErr;
    }
    const activeModel = overrideRequested ? modelOverride.trim() : candidate.model;
    const modelPolicy = { noQwen: effectiveNoQwen, disallowFamilies: reqDisallowFamilies };
    if (overrideRequested) {
      const blocked = isModelDisallowedByRepoPolicy(activeModel, modelPolicy);
      if (blocked.disallowed) {
        const policyErr = new Error(blocked.reason);
        policyErr.code = blocked.code;
        throw policyErr;
      }
    }

    if (
      attemptIdx > 0 &&
      ledger &&
      typeof ledger.isCircuitOpen === "function" &&
      ledger.isCircuitOpen(candidate.backend_id, Date.now(), { model: activeModel }).open
    ) {
      continue;
    }

    if (typeof onProgress === "function") {
      onProgress({
        progress: attemptIdx,
        total: plan.length,
        message: `Dispatching to ${candidate.backend_id} (${activeModel}, tier=${candidate.tier})`,
      });
    }

    const shouldRedact =
      Boolean(config.redact_always) ||
      candidate.locality !== "local" ||
      !isLoopbackImpl(candidate.base_url);

    const effSystemPrompt = shouldRedact ? systemPromptScan.text : String(systemPrompt || "");
    const effTask = shouldRedact ? taskScan.text : String(task || "");
    const effContent = shouldRedact ? contentScan.text : String(content || "");
    const effContext = shouldRedact ? contextScan.text : String(context || "");
    redactionsApplied = shouldRedact ? totalRedactionsAvailable : 0;

    // Smart context packing if payload exceeds candidate safe char window (~3 chars/token safe budget)
    const isMagnitudeCand = isMagnitudeBackend(candidate.backendConfig || candidate);
    const baseSafeChars = Math.max(2048, Math.floor((candidate.context_window || 32768) * 3));
    const safeCharBudget = isMagnitudeCand
      ? Math.max(
          2048,
          capContextBudgetForBackend(candidate.backendConfig || candidate, baseSafeChars) -
            effSystemPrompt.length -
            512
        )
      : baseSafeChars;
    const packedRes = packRequestContext({
      task: effTask,
      content: effContent,
      context: effContext,
      maxChars: safeCharBudget,
    });
    lastPackedMeta = {
      packed: packedRes.packed,
      droppedFiles: packedRes.droppedFiles,
      keptFiles: packedRes.keptFiles,
    };

    // Two-way indirect prompt-injection fencing (G8) with static prefix ahead of volatile task tail
    const parts = [];
    const warnings = [];
    if (packedRes.content) {
      const fencedBody = wrapImpl(packedRes.content, { label: "UNTRUSTED_CONTENT" });
      if (fencedBody.systemWarning) warnings.push(fencedBody.systemWarning);
      parts.push(`## Content\n${fencedBody.fencedText}`);
    }
    if (packedRes.context) {
      const fencedCtx = wrapImpl(packedRes.context, { label: "UNTRUSTED_CONTEXT" });
      if (fencedCtx.systemWarning) warnings.push(fencedCtx.systemWarning);
      parts.push(`## Context\n${fencedCtx.fencedText}`);
    }
    if (packedRes.task) {
      parts.push(`## Task\n${packedRes.task}`);
    }

    const finalSystemPrompt = [effSystemPrompt, ...new Set(warnings)].filter(Boolean).join("\n\n");
    const finalUserPrompt = parts.join("\n\n");

    const isPaidCandidate = candidate.locality !== "local" && candidate.cost_tier !== "free";
    const intendedTier = floorDecision.contextFloorBumped
      ? floorDecision.effectiveTier
      : difficulty.recommendedTier;
    const openaiPlan = resolveOpenAIReasoningPlan({
      toolName,
      requestedTier: tier,
      effectiveTier: intendedTier,
      provider: candidate.provider,
      locality: candidate.locality,
      model: activeModel,
    });
    const hasCallerMaxTokens =
      typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0;
    const candidateRunawayCap =
      !hasCallerMaxTokens && candidate.locality === "local"
        ? getLocalRunawayTokenCeiling(activeModel, config.routing_policy)
        : null;
    let candidateOpenAIEffort = openaiPlan ? openaiPlan.effort : null;
    let candidateMaxTokens = hasCallerMaxTokens
      ? maxTokens
      : isPaidCandidate
        ? (openaiPlan ? openaiPlan.maxTokens : 4096)
        : (candidateRunawayCap ?? undefined);
    const baseTimeoutMs = config.timeout_ms || DEFAULT_CONFIG.timeout_ms;
    const hasCustomTimeoutMs = baseTimeoutMs !== DEFAULT_CONFIG.timeout_ms;
    let candidateTimeoutMs =
      !hasCustomTimeoutMs &&
      openaiPlan &&
      openaiPlan.timeoutMs > baseTimeoutMs &&
      (!isPaidCandidate || candidateMaxTokens >= 16000)
        ? Math.max(baseTimeoutMs, openaiPlan.timeoutMs)
        : baseTimeoutMs;
    const attemptInputChars = finalSystemPrompt.length + finalUserPrompt.length;
    let nextWorstCaseCost = estimateRequestCostUsd({
      locality: candidate.locality,
      costTier: candidate.cost_tier,
      inputChars: attemptInputChars,
      maxTokens: candidateMaxTokens,
    });

    if (isPaidCandidate) {
      let projectedTotal = Number((cumulativeEstimatedCostUsd + nextWorstCaseCost).toFixed(6));
      if (
        projectedTotal > effectiveMaxCost + 1e-9 &&
        !hasCallerMaxTokens &&
        openaiPlan &&
        candidateMaxTokens === 16000
      ) {
        candidateMaxTokens = 4096;
        candidateOpenAIEffort = "medium";
        candidateTimeoutMs = baseTimeoutMs;
        nextWorstCaseCost = estimateRequestCostUsd({
          locality: candidate.locality,
          costTier: candidate.cost_tier,
          inputChars: attemptInputChars,
          maxTokens: candidateMaxTokens,
        });
        projectedTotal = Number((cumulativeEstimatedCostUsd + nextWorstCaseCost).toFixed(6));
      }
      if (projectedTotal > effectiveMaxCost + 1e-9) {
        const budgetErr = new Error(
          `Budget cap exceeded before attempt ${attemptIdx + 1} (${candidate.candidate_id}): projected cumulative cost $${projectedTotal.toFixed(6)} exceeds max_cost_usd $${effectiveMaxCost.toFixed(6)}.`
        );
        budgetErr.code = "BUDGET_CAP_EXCEEDED";
        budgetErr.projectedCostUsd = projectedTotal;
        budgetErr.maxCostUsd = effectiveMaxCost;
        budgetErr.escalation_chain = escalationChain;
        if (ledger) {
          ledger.recordEvent({
            tool: toolName,
            session_id: activeSessionId,
            backend_id: candidate.backend_id,
            model: activeModel,
            locality: candidate.locality,
            tier: candidate.tier,
            routing_reason: routingReasonWithRole,
            offloaded_file_bytes: offloadedFileBytes,
            task_label: taskLabel,
            ok: false,
            error_code: "BUDGET_CAP_EXCEEDED",
            escalated: attemptIdx > 0,
            escalation_hops: attemptIdx,
            redactions_applied: redactionsApplied,
            secret_detected: secretDetected,
            estimated_cost_usd: cumulativeEstimatedCostUsd,
          });
        }
        throw budgetErr;
      }
    }

    const effectiveIdleStopMs =
      hardware?.power_source === "battery" &&
      typeof config?.battery_idle_stop_ms === "number" &&
      Number.isFinite(config.battery_idle_stop_ms)
        ? Math.min(candidate.backendConfig?.idle_stop_ms ?? 900000, config.battery_idle_stop_ms)
        : (candidate.backendConfig?.idle_stop_ms ?? 900000);

    const attemptStart = Date.now();
    const resolvedGpuCount = resolveGpuCount(hardware);
    const globalMaxBudgetUsd =
      typeof config.max_cost_usd === "number" && Number.isFinite(config.max_cost_usd)
        ? config.max_cost_usd
        : 0;
    const latticeInput = deriveDispatchLatticeInput({
      config: { ...config, max_cost_usd: effectiveMaxCost },
      locality: candidate.locality,
      targetUrl: candidate.base_url,
      costTier: candidate.cost_tier,
      estimatedCostUsd: isPaidCandidate ? nextWorstCaseCost : 0,
      confidentialityTier: confidentiality,
      publicOnly: Boolean(candidate.public_only),
      dataRetention: candidate.data_retention ?? null,
      apiKeyEnv: candidate.api_key_env || "",
      repoName: effectiveRepoName,
      modelId: activeModel,
      dataClass: reqDataClass,
      integrity: reqIntegrity,
      routeTier: reqRouteTier,
      gpuCount: resolvedGpuCount,
      requestedConcurrency: 1,
      maxBudgetUsd: globalMaxBudgetUsd,
    });
    const reservationId =
      inFlightLedger && typeof inFlightLedger.reserve === "function"
        ? `${activeSessionId || "req"}:${crypto.randomUUID()}:a${attemptIdx}`
        : null;
    const rawFallbackModel =
      activeModel === candidate.model &&
      candidate.fallback_model &&
      !isModelDisallowedByRepoPolicy(candidate.fallback_model, modelPolicy).disallowed
        ? candidate.fallback_model
        : "";
    const fallbackCostTier = candidate.fallback_cost_tier || candidate.cost_tier;
    const fallbackLatticeOk = rawFallbackModel
      ? evaluateDispatchLattice(
          deriveDispatchLatticeInput({
            config: { ...config, max_cost_usd: effectiveMaxCost },
            locality: candidate.locality,
            targetUrl: candidate.base_url,
            costTier: fallbackCostTier,
            estimatedCostUsd:
              candidate.locality !== "local" && fallbackCostTier !== "free"
                ? nextWorstCaseCost
                : 0,
            confidentialityTier: confidentiality,
            publicOnly: Boolean(candidate.public_only),
            dataRetention: candidate.data_retention ?? null,
            apiKeyEnv: candidate.api_key_env || "",
            repoName: effectiveRepoName,
            modelId: rawFallbackModel,
            dataClass: reqDataClass,
            integrity: reqIntegrity,
            routeTier: reqRouteTier,
            gpuCount: resolvedGpuCount,
            requestedConcurrency: 1,
            maxBudgetUsd: globalMaxBudgetUsd,
          })
        ).allowed
      : false;
    const safeFallbackModel = fallbackLatticeOk ? rawFallbackModel : "";
    const latticeDecision = reservationId
      ? inFlightLedger.reserve(reservationId, latticeInput)
      : evaluateDispatchLattice(latticeInput);
    if (!latticeDecision.allowed) {
      if (ledger) {
        ledger.recordEvent({
          tool: toolName,
          session_id: activeSessionId,
          backend_id: candidate.backend_id,
          model: activeModel,
          locality: candidate.locality,
          tier: candidate.tier,
          routing_reason: routingReasonWithRole,
          offloaded_file_bytes: offloadedFileBytes,
          task_label: taskLabel,
          ok: false,
          error_code: latticeDecision.reason,
          escalated: attemptIdx > 0,
          escalation_hops: attemptIdx,
          redactions_applied: redactionsApplied,
          secret_detected: secretDetected,
          estimated_cost_usd: cumulativeEstimatedCostUsd,
        });
      }
      const denyErr = new Error(
        `Dispatch denied by policy lattice before attempt ${attemptIdx + 1} (${candidate.candidate_id}): ${latticeDecision.reason}.`
      );
      denyErr.code = latticeDecision.reason;
      denyErr.escalation_chain = escalationChain;
      throw denyErr;
    }
    const needsSingleGpuTurn =
      Boolean(inFlightLedger) &&
      (candidate.locality === "local" || latticeInput.routeTier === "LOCAL_AIRGAP") &&
      resolvedGpuCount <= 1;
    let releaseGpuTurn = null;
    try {
      if (needsSingleGpuTurn) {
        releaseGpuTurn = await acquireSingleGpuTurn(inFlightLedger, signal);
      }
      const invoke = () =>
        callLlmImpl(
          {
            provider: candidate.provider,
            backend: candidate.backend,
            baseUrl: candidate.base_url,
            apiKey: candidate.api_key,
            model: activeModel,
            // A caller-supplied model override or policy-denied fallback never silently dispatches.
            fallbackModel: safeFallbackModel,
            fallbackCostTier: safeFallbackModel ? (candidate.fallback_cost_tier ?? null) : null,
            systemPrompt: finalSystemPrompt,
            userPrompt: finalUserPrompt,
            images,
            locality: candidate.locality,
            costTier: candidate.cost_tier,
            dataRetention: candidate.data_retention ?? null,
            enforceZdr: Boolean(candidate.enforce_zdr),
            tier: candidate.tier,
            timeoutMs: candidateTimeoutMs,
            ...(hasCallerMaxTokens || (isPaidCandidate && openaiPlan) || candidateRunawayCap
              ? { maxTokens: candidateMaxTokens }
              : {}),
            ...(config.routing_policy ? { routingPolicy: config.routing_policy } : {}),
            maxCostUsd: effectiveMaxCost,
            spentCostUsd: cumulativeEstimatedCostUsd,
            temperature,
            responseFormat,
            ...(geminiCacheControlMode ? { geminiCacheControlMode } : {}),
            ...(thinkingLevel ? { thinkingLevel } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(openaiPlan && candidateOpenAIEffort
              ? { openaiReasoningEffort: candidateOpenAIEffort }
              : {}),
            ...(candidate.single_tool_per_turn && hasJsonTools ? { parallelToolCalls: false } : {}),
            numCtx: candidate.backendConfig?.num_ctx || candidate.context_window,
            keepAlive:
              candidate.backendConfig?.auto_manage && effectiveIdleStopMs > 0
                ? `${Math.max(1, Math.ceil(effectiveIdleStopMs / 1000))}s`
                : hardware?.power_source === "battery" && effectiveIdleStopMs > 0
                  ? `${Math.max(1, Math.ceil(effectiveIdleStopMs / 1000))}s`
                  : "5m",
            signal,
          },
          runtime.pathGuardOptions && !deps.pathGuardOptions
            ? { ...deps, pathGuardOptions: runtime.pathGuardOptions }
            : deps
        );

      const isMagnitudeCand =
        candidate.locality === "local" && isMagnitudeBackend(candidate.backendConfig || candidate);
      const magnitudeEnabled = (config.local_backends || []).some(
        (b) => b?.enabled !== false && isMagnitudeBackend(b) && b?.lease_guard !== false
      );
      const res =
        isMagnitudeCand &&
        candidate.backendConfig?.lease_guard !== false &&
        localManager &&
        typeof localManager.withMagnitudeLease === "function"
          ? await localManager.withMagnitudeLease(candidate.backendConfig || candidate, invoke, {
              signal,
              requestTimeoutMs: config.timeout_ms || 150000,
              minFreeVramMib: config.min_free_vram_mib ?? 6500,
            })
          : candidate.locality === "local" && candidate.backendConfig?.auto_manage && localManager
            ? await localManager.withManagedBackend(candidate.backendConfig, invoke, {
                signal,
                requestTimeoutMs: config.timeout_ms || 150000,
                idleStopMs: effectiveIdleStopMs,
                useGpuLease: magnitudeEnabled,
              })
            : await invoke();

      const attemptActualCost = isPaidCandidate
        ? typeof res.estimatedCostUsd === "number" &&
          Number.isFinite(res.estimatedCostUsd) &&
          res.estimatedCostUsd > 0
          ? res.estimatedCostUsd
          : res.usage && (res.usage.promptTokens > 0 || res.usage.completionTokens > 0)
            ? estimateRequestCostUsd({
                locality: candidate.locality,
                costTier: candidate.cost_tier,
                promptTokens: res.usage.promptTokens,
                completionTokens: res.usage.completionTokens,
                inputChars: attemptInputChars,
                maxTokens: candidateMaxTokens,
              })
            : nextWorstCaseCost
        : 0;
      cumulativeEstimatedCostUsd = Number(
        (cumulativeEstimatedCostUsd + attemptActualCost).toFixed(6)
      );

      lastResult = res;
      lastCandidate = candidate;

      const escalationDecision =
        allowEscalation && attemptIdx < plan.length - 1 && typeof shouldEscalate === "function"
          ? shouldEscalate(res, candidate, attemptIdx)
          : { escalate: false };

      const resolvedPromptTokens =
        Number(res.usage?.promptTokens || 0) > 0
          ? Number(res.usage.promptTokens)
          : Math.ceil(attemptInputChars / 4);
      const resolvedCompletionTokens =
        Number(res.usage?.completionTokens || 0) > 0
          ? Number(res.usage.completionTokens)
          : Math.max(1, Math.ceil(String(res.text || "").length / 4));

      if (escalationDecision?.escalate) {
        escalationChain.push({
          backend_id: candidate.backend_id,
          model: res.model || activeModel,
          tier: candidate.tier,
          status: "escalated",
          reason: escalationDecision.reason || "Quality or refusal escalation triggered",
        });
        if (ledger) {
          ledger.recordEvent({
            tool: toolName,
            session_id: activeSessionId,
            backend_id: candidate.backend_id,
            model: res.model || activeModel,
            locality: candidate.locality,
            tier: candidate.tier,
            routing_reason: routingReasonWithRole,
            offloaded_file_bytes: offloadedFileBytes,
            task_label: taskLabel,
            ok: true,
            refused: /UNCERTAIN_REFUSAL|refus/i.test(String(escalationDecision.reason || "")),
            parse_fallback: /JSON/i.test(String(escalationDecision.reason || "")),
            prompt_tokens: resolvedPromptTokens,
            completion_tokens: resolvedCompletionTokens,
            latency_ms: res.latencyMs ?? Date.now() - attemptStart,
            escalated: true,
            escalation_hops: attemptIdx + 1,
            redactions_applied: redactionsApplied,
            secret_detected: secretDetected,
            estimated_cost_usd: attemptActualCost,
          });
        }
        continue;
      }

      escalationChain.push({
        backend_id: candidate.backend_id,
        model: res.model || activeModel,
        tier: candidate.tier,
        status: "succeeded",
        reason: attemptIdx > 0 ? "Escalation succeeded" : "Primary attempt succeeded",
      });

      if (ledger) {
        ledger.recordEvent({
          tool: toolName,
          session_id: activeSessionId,
          backend_id: candidate.backend_id,
          model: res.model || activeModel,
          locality: candidate.locality,
          tier: candidate.tier,
          routing_reason: routingReasonWithRole,
          offloaded_file_bytes: offloadedFileBytes,
          task_label: taskLabel,
          ok: true,
          prompt_tokens: resolvedPromptTokens,
          completion_tokens: resolvedCompletionTokens,
          latency_ms: res.latencyMs ?? Date.now() - attemptStart,
          escalated: attemptIdx > 0,
          escalation_hops: attemptIdx,
          redactions_applied: redactionsApplied,
          secret_detected: secretDetected,
          estimated_cost_usd: attemptActualCost,
        });
      }

      return {
        ok: true,
        text: res.text,
        usage: res.usage,
        finish_reason: res.finishReason || "",
        truncated: res.finishReason === "length",
        backend_used: candidate.backend_id,
        model_used: res.model || activeModel,
        locality: candidate.locality,
        tier: candidate.tier,
        escalated: attemptIdx > 0,
        escalation_hops: attemptIdx,
        escalation_chain: escalationChain,
        context_floor_bumped: floorDecision.contextFloorBumped,
        context_floor_reason: floorDecision.bumpReason,
        routing_reason: routingReasonWithRole,
        packed: lastPackedMeta.packed,
        dropped_files: lastPackedMeta.droppedFiles,
        redactions_applied: redactionsApplied,
        secret_detected: secretDetected,
        estimated_cost_usd: cumulativeEstimatedCostUsd,
        latency_ms: res.latencyMs ?? Date.now() - attemptStart,
        fallback_used: Boolean(res.fallbackUsed),
        reasoning_retry_used: Boolean(res.reasoningRetryUsed),
        ...(routeWarnings.length > 0 ? { warnings: routeWarnings } : {}),
        ...(res.vram_drain_warning ? { vram_drain_warning: res.vram_drain_warning } : {}),
      };
    } catch (err) {
      lastError = err;
      const aborted = Boolean(
        signal?.aborted ||
          err?.aborted === true ||
          (err?.name === "AbortError" && err?.aborted !== false)
      );
      if (isPaidCandidate && !aborted) {
        const spentOnFailure =
          err?.code === "BUDGET_CAP_EXCEEDED"
            ? typeof err?.spentCostUsd === "number" && Number.isFinite(err.spentCostUsd)
              ? err.spentCostUsd
              : 0
            : typeof err?.spentCostUsd === "number" &&
                Number.isFinite(err.spentCostUsd) &&
                err.spentCostUsd > 0
              ? err.spentCostUsd
              : nextWorstCaseCost;
        cumulativeEstimatedCostUsd = Number(
          (cumulativeEstimatedCostUsd + spentOnFailure).toFixed(6)
        );
      }
      escalationChain.push({
        backend_id: candidate.backend_id,
        model: activeModel,
        tier: candidate.tier,
        status: aborted ? "aborted" : "failed",
        reason: err instanceof Error ? err.message : String(err),
      });

      if (ledger) {
        ledger.recordEvent({
          tool: toolName,
          session_id: activeSessionId,
          backend_id: candidate.backend_id,
          model: activeModel,
          locality: candidate.locality,
          tier: candidate.tier,
          routing_reason: routingReasonWithRole,
          offloaded_file_bytes: offloadedFileBytes,
          task_label: taskLabel,
          ok: false,
          aborted,
          error_code: err?.code || (err?.status ? `HTTP_${err.status}` : "PROVIDER_ERROR"),
          http_status: typeof err?.status === "number" ? err.status : null,
          retry_after_ms: typeof err?.retryAfterMs === "number" ? err.retryAfterMs : null,
          latency_ms: Date.now() - attemptStart,
          escalated: attemptIdx > 0,
          escalation_hops: attemptIdx,
          redactions_applied: redactionsApplied,
          secret_detected: secretDetected,
        });
      }

      if (aborted || err?.code === "BUDGET_CAP_EXCEEDED" || String(err?.code || "").startsWith("DENY_")) {
        if (err?.code === "BUDGET_CAP_EXCEEDED" && !err.escalation_chain) {
          err.escalation_chain = escalationChain;
        }
        throw err;
      }

      if (!allowEscalation && !transportFailoverExpanded && isTransientTransportError(err) && transportFailoverPeers.length > 0) {
        transportFailoverExpanded = true;
        plan.push(...transportFailoverPeers);
      }
    } finally {
      if (typeof releaseGpuTurn === "function") {
        releaseGpuTurn();
      }
      if (reservationId && inFlightLedger && typeof inFlightLedger.release === "function") {
        inFlightLedger.release(reservationId);
      }
    }
  }

  // If last attempt returned a response (e.g. refusal on final hop), return it cleanly
  if (lastResult && lastCandidate) {
    return {
      ok: true,
      text: lastResult.text,
      usage: lastResult.usage,
      finish_reason: lastResult.finishReason || "",
      truncated: lastResult.finishReason === "length",
      backend_used: lastCandidate.backend_id,
      model_used: lastResult.model || lastCandidate.model,
      locality: lastCandidate.locality,
      tier: lastCandidate.tier,
      escalated: escalationChain.length > 1,
      escalation_hops: Math.max(0, escalationChain.length - 1),
      escalation_chain: escalationChain,
      context_floor_bumped: floorDecision.contextFloorBumped,
      context_floor_reason: floorDecision.bumpReason,
      routing_reason: routingReasonWithRole,
      packed: lastPackedMeta.packed,
      dropped_files: lastPackedMeta.droppedFiles,
      redactions_applied: redactionsApplied,
      secret_detected: secretDetected,
      estimated_cost_usd: cumulativeEstimatedCostUsd,
      latency_ms: lastResult.latencyMs ?? 0,
      ...(routeWarnings.length > 0 ? { warnings: routeWarnings } : {}),
      ...(lastResult.vram_drain_warning
        ? { vram_drain_warning: lastResult.vram_drain_warning }
        : {}),
    };
  }

  const finalErr = new Error(
    `All ${plan.length} routed attempt(s) failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`
  );
  finalErr.code = lastError?.code || "ALL_ATTEMPTS_FAILED";
  finalErr.escalation_chain = escalationChain;
  throw finalErr;
}
