import fs from "node:fs";
import path from "node:path";
import { isOfflineMode } from "../safety/offline.mjs";
import { isLoopbackUrl, safeFetch, validateBaseUrl } from "../safety/ssrf.mjs";

export const STANDARD_CLOUD_ENV_KEYS = Object.freeze([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "NVIDIA_API_KEY",
  "OPENCODE_API_KEY",
]);

const STANDARD_LOCAL_SERVERS = Object.freeze([
  {
    id: "llama-server",
    backend: "llama-server",
    base_url: "http://127.0.0.1:8080/v1",
    num_ctx: 65536,
  },
  {
    id: "ollama",
    backend: "ollama",
    base_url: "http://127.0.0.1:11434/v1",
    num_ctx: 32768,
  },
  {
    id: "lm-studio",
    backend: "lm-studio",
    base_url: "http://127.0.0.1:1234/v1",
    num_ctx: 32768,
  },
  {
    id: "vllm",
    backend: "vllm",
    base_url: "http://127.0.0.1:8000/v1",
    num_ctx: 32768,
  },
]);

const EXCLUDED_LOCAL_MODEL_RE = /embed|mmproj|rerank|whisper|tts/i;
const VISION_NAME_HINT_RE = /\bvl\b|[-_:]vl\b|vision|llava|pixtral|minicpm-v|moondream|qwen2\.?5-vl|qwen3-vl|gemma-?[34]/i;

const DEFAULT_NEGATIVE_CACHE_TTL_MS = 30000;
const negativeEndpointCache = new Map();

/**
 * Clears the in-memory negative endpoint discovery cache.
 */
export function clearEndpointCache() {
  negativeEndpointCache.clear();
}

/**
 * Presence-only check for standard cloud API key environment variables.
 * Returns booleans only - never logs, stores, or returns secret values.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {{
 *   OPENAI_API_KEY: boolean,
 *   ANTHROPIC_API_KEY: boolean,
 *   GEMINI_API_KEY: boolean,
 *   OPENROUTER_API_KEY: boolean,
 *   GROQ_API_KEY: boolean,
 *   NVIDIA_API_KEY: boolean,
 *   OPENCODE_API_KEY: boolean
 * }}
 */
export function detectCloudEnvKeys(env = process.env) {
  const flags = {};
  for (const key of STANDARD_CLOUD_ENV_KEYS) {
    const raw = env?.[key];
    flags[key] = typeof raw === "string" && raw.trim().length > 0;
  }
  return flags;
}

function isAbortLikeError(err, parentSignal) {
  if (parentSignal?.aborted) {
    return true;
  }
  if (!err || typeof err !== "object") {
    return false;
  }
  if (err.name === "AbortError" || err.name === "TimeoutError") {
    return true;
  }
  if (err.code === "ABORT_ERR" || err.aborted === true) {
    return true;
  }
  return false;
}

function normalizeOriginKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname === "localhost" ? "127.0.0.1" : u.hostname.toLowerCase();
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    return `${u.protocol}//${host}:${port}`;
  } catch {
    return String(rawUrl).trim().toLowerCase();
  }
}

function getRootOriginUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  return `${parsed.protocol}//${parsed.host}`;
}

function getOpenAiV1BaseUrl(rawUrl) {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(trimmed);
    if (!parsed.pathname || parsed.pathname === "/") {
      return `${parsed.protocol}//${parsed.host}/v1`;
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}

const REPEATABLE_INI_KEYS = new Set(["override-tensor", "override-kv"]);

/**
 * Parses a llama.cpp `--models-preset` INI file, merging `[*]` defaults into each model section.
 * Returns null if the path is empty or does not exist.
 */
export function parseLlamaModelsPreset(presetPath, { fsImpl = fs } = {}) {
  if (!presetPath || typeof presetPath !== "string" || !fsImpl.existsSync(presetPath)) {
    return null;
  }
  let raw = "";
  try {
    raw = String(fsImpl.readFileSync(presetPath, "utf8") ?? "");
  } catch {
    return null;
  }

  const rawSections = new Map();
  let current = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) {
      continue;
    }
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      current = sectionMatch[1].trim();
      if (!rawSections.has(current)) {
        rawSections.set(current, {});
      }
      continue;
    }
    if (current === null) {
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = line.slice(0, eqIdx).trim().toLowerCase();
    const val = line.slice(eqIdx + 1).trim();
    const sectionObj = rawSections.get(current);
    if (REPEATABLE_INI_KEYS.has(key) && Object.prototype.hasOwnProperty.call(sectionObj, key)) {
      if (val) {
        sectionObj[key] = sectionObj[key] ? `${sectionObj[key]}\n${val}` : val;
      }
    } else {
      sectionObj[key] = val;
    }
  }

  const defaults = rawSections.get("*") || {};
  const globalRawKeys = Object.keys(defaults).sort();
  const presetDir = path.dirname(presetPath);
  const sections = {};

  for (const [sectionName, sectionVals] of rawSections.entries()) {
    if (sectionName === "*") continue;
    const vals = { ...defaults, ...sectionVals };
    const rawKeys = Object.keys(vals).sort();
    const model = String(vals.model ?? "").trim();
    const mmproj = String(vals.mmproj ?? "").trim();
    let mmprojExists = false;
    if (mmproj) {
      const resolvedMmproj = path.isAbsolute(mmproj) ? mmproj : path.resolve(presetDir, mmproj);
      try {
        mmprojExists = Boolean(fsImpl.existsSync(resolvedMmproj));
      } catch {
        mmprojExists = false;
      }
    }
    const cpuMoe = /^(1|true|yes|on)$/i.test(String(vals["cpu-moe"] ?? ""));
    const nGpuLayers = String(vals["n-gpu-layers"] ?? "").trim();
    const cpuOffload = Boolean(
      cpuMoe ||
        /^auto$/i.test(nGpuLayers) ||
        vals["n-cpu-moe"] !== undefined ||
        vals["override-tensor"] !== undefined ||
        nGpuLayers === "0"
    );
    const parsedCtx = Number(vals["ctx-size"]);
    const ctxSize = Number.isInteger(parsedCtx) && parsedCtx > 0 ? parsedCtx : undefined;

    const specType = String(vals["spec-type"] ?? "").trim();
    const modelDraft = String(vals["model-draft"] ?? "").trim();
    let modelDraftExists = false;
    if (modelDraft) {
      const resolvedDraft = path.isAbsolute(modelDraft) ? modelDraft : path.resolve(presetDir, modelDraft);
      try {
        modelDraftExists = Boolean(fsImpl.existsSync(resolvedDraft));
      } catch {
        modelDraftExists = false;
      }
    }
    const rawDraftNMax = String(vals["spec-draft-n-max"] ?? "").trim();
    const parsedDraftNMax = Number(rawDraftNMax);
    const specDraftNMax =
      rawDraftNMax !== "" && Number.isInteger(parsedDraftNMax) && parsedDraftNMax > 0
        ? parsedDraftNMax
        : undefined;
    const rawDraftPMin = String(vals["spec-draft-p-min"] ?? "").trim();
    const parsedDraftPMin = Number(rawDraftPMin);
    const specDraftPMin =
      rawDraftPMin !== "" &&
      Number.isFinite(parsedDraftPMin) &&
      parsedDraftPMin >= 0 &&
      parsedDraftPMin <= 1
        ? parsedDraftPMin
        : undefined;
    const rawMoeCacheFit = String(vals["moe-cache-fit"] ?? "").trim();
    const moeCacheFit = rawMoeCacheFit !== "" ? /^(1|true|yes|on)$/i.test(rawMoeCacheFit) : undefined;
    const rawCtxCkpts = String(vals["ctx-checkpoints"] ?? "").trim();
    const parsedCtxCkpts = Number(rawCtxCkpts);
    const ctxCheckpoints =
      rawCtxCkpts !== "" && Number.isInteger(parsedCtxCkpts) && parsedCtxCkpts >= 0
        ? parsedCtxCkpts
        : undefined;
    const rawMinStep = String(vals["checkpoint-min-step"] ?? "").trim();
    const parsedMinStep = Number(rawMinStep);
    const checkpointMinStep =
      rawMinStep !== "" && Number.isInteger(parsedMinStep) && parsedMinStep >= 0
        ? parsedMinStep
        : undefined;
    const rawCacheRam = String(vals["cache-ram"] ?? "").trim();
    const parsedCacheRam = Number(rawCacheRam);
    const cacheRam =
      rawCacheRam !== "" &&
      Number.isFinite(parsedCacheRam) &&
      (parsedCacheRam >= 0 || parsedCacheRam === -1)
        ? parsedCacheRam
        : undefined;
    const rawSwaFull = String(vals["swa-full"] ?? "").trim();
    const swaFull = rawSwaFull !== "" ? /^(1|true|yes|on)$/i.test(rawSwaFull) : undefined;
    const cacheTypeK = String(vals["cache-type-k"] ?? "").trim().toLowerCase();
    const cacheTypeV = String(vals["cache-type-v"] ?? "").trim().toLowerCase();
    const rawParallel = String(vals.parallel ?? "").trim();
    const parsedParallel = Number(rawParallel);
    const parallel =
      rawParallel !== "" &&
      Number.isInteger(parsedParallel) &&
      (parsedParallel > 0 || parsedParallel === -1)
        ? parsedParallel
        : undefined;
    const fit = String(vals.fit ?? "").trim().toLowerCase();
    const rawNCpuMoe = String(vals["n-cpu-moe"] ?? "").trim();
    const parsedNCpuMoe = Number(rawNCpuMoe);
    const nCpuMoe =
      rawNCpuMoe !== "" && Number.isInteger(parsedNCpuMoe) && parsedNCpuMoe >= 0
        ? parsedNCpuMoe
        : undefined;
    const overrideTensor = String(vals["override-tensor"] ?? "").trim();
    const overrideKv = String(vals["override-kv"] ?? "").trim();
    const rawNoRepack = String(vals["no-repack"] ?? "").trim();
    const noRepack = /^(1|true|yes|on)$/i.test(rawNoRepack)
      ? true
      : /^(0|false|no|off)$/i.test(rawNoRepack)
        ? false
        : undefined;
    const loadMode = String(vals["load-mode"] ?? "").trim().toLowerCase();
    const lazyMode = String(vals["lazy-mode"] ?? "").trim().toLowerCase();
    const rawUbatchSize = String(vals["ubatch-size"] ?? "").trim();
    const parsedUbatchSize = Number(rawUbatchSize);
    const ubatchSize =
      rawUbatchSize !== "" && Number.isInteger(parsedUbatchSize) && parsedUbatchSize > 0
        ? parsedUbatchSize
        : undefined;
    const reasoning = String(vals.reasoning ?? "").trim().toLowerCase();
    const rawReasoningBudget = String(vals["reasoning-budget"] ?? "").trim();
    const parsedReasoningBudget = Number(rawReasoningBudget);
    const reasoningBudget =
      rawReasoningBudget !== "" &&
      Number.isInteger(parsedReasoningBudget) &&
      parsedReasoningBudget >= -1
        ? parsedReasoningBudget
        : undefined;
    const reasoningPreserve = String(vals["reasoning-preserve"] ?? "").trim().toLowerCase();
    const chatTemplateKwargs = String(vals["chat-template-kwargs"] ?? "").trim();

    sections[sectionName] = {
      model,
      mmproj,
      mmproj_exists: mmprojExists,
      cpu_moe: cpuMoe,
      n_gpu_layers: nGpuLayers,
      cpu_offload: cpuOffload,
      raw_keys: rawKeys,
      ...(ctxSize !== undefined ? { ctx_size: ctxSize } : {}),
      ...(specType ? { spec_type: specType } : {}),
      ...(modelDraft ? { model_draft: modelDraft, model_draft_exists: modelDraftExists } : {}),
      ...(specDraftNMax !== undefined ? { spec_draft_n_max: specDraftNMax } : {}),
      ...(specDraftPMin !== undefined ? { spec_draft_p_min: specDraftPMin } : {}),
      ...(moeCacheFit !== undefined ? { moe_cache_fit: moeCacheFit } : {}),
      ...(ctxCheckpoints !== undefined ? { ctx_checkpoints: ctxCheckpoints } : {}),
      ...(checkpointMinStep !== undefined ? { checkpoint_min_step: checkpointMinStep } : {}),
      ...(cacheRam !== undefined ? { cache_ram: cacheRam } : {}),
      ...(swaFull !== undefined ? { swa_full: swaFull } : {}),
      ...(cacheTypeK ? { cache_type_k: cacheTypeK } : {}),
      ...(cacheTypeV ? { cache_type_v: cacheTypeV } : {}),
      ...(parallel !== undefined ? { parallel } : {}),
      ...(fit ? { fit } : {}),
      ...(nCpuMoe !== undefined ? { n_cpu_moe: nCpuMoe } : {}),
      ...(overrideTensor ? { override_tensor: overrideTensor } : {}),
      ...(overrideKv ? { override_kv: overrideKv } : {}),
      ...(noRepack !== undefined ? { no_repack: noRepack } : {}),
      ...(loadMode ? { load_mode: loadMode } : {}),
      ...(lazyMode ? { lazy_mode: lazyMode } : {}),
      ...(ubatchSize !== undefined ? { ubatch_size: ubatchSize } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(reasoningBudget !== undefined ? { reasoning_budget: reasoningBudget } : {}),
      ...(reasoningPreserve ? { reasoning_preserve: reasoningPreserve } : {}),
      ...(chatTemplateKwargs ? { chat_template_kwargs: chatTemplateKwargs } : {}),
    };
  }

  return { presetPath, global_raw_keys: globalRawKeys, sections };
}

function buildCandidateTargets(config, includeStandardDefaults = true) {
  const configured = Array.isArray(config?.local_backends) ? config.local_backends : [];
  const disabledIds = new Set();
  const disabledOrigins = new Set();
  const seenIds = new Set();
  const seenOrigins = new Set();
  const targets = [];

  for (const entry of configured) {
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const baseUrl = typeof entry.base_url === "string" ? entry.base_url.trim() : "";
    if (entry.enabled === false) {
      if (id) disabledIds.add(id);
      if (baseUrl) disabledOrigins.add(normalizeOriginKey(baseUrl));
      continue;
    }
    if (!id || !baseUrl) continue;

    seenIds.add(id);
    seenOrigins.add(normalizeOriginKey(baseUrl));
    targets.push({
      id,
      backend: typeof entry.backend === "string" && entry.backend.trim() ? entry.backend.trim() : id,
      base_url: baseUrl,
      num_ctx:
        typeof entry.num_ctx === "number" && Number.isInteger(entry.num_ctx) && entry.num_ctx > 0
          ? entry.num_ctx
          : 32768,
      llama_models_preset:
        typeof entry.llama_models_preset === "string" ? entry.llama_models_preset.trim() : "",
    });
  }

  if (includeStandardDefaults) {
    for (const std of STANDARD_LOCAL_SERVERS) {
      const originKey = normalizeOriginKey(std.base_url);
      if (
        disabledIds.has(std.id) ||
        disabledOrigins.has(originKey) ||
        seenIds.has(std.id) ||
        seenOrigins.has(originKey)
      ) {
        continue;
      }
      seenIds.add(std.id);
      seenOrigins.add(originKey);
      targets.push({ ...std });
    }
  }

  return targets;
}

function extractOllamaShowCapabilities(modelId, showData, fallbackCtx) {
  let hasVision = VISION_NAME_HINT_RE.test(modelId);
  let hasTools = false;
  let contextWindow = fallbackCtx;

  if (showData && typeof showData === "object") {
    if (typeof showData.vision === "boolean") {
      hasVision = showData.vision;
    }
    if (typeof showData.tools === "boolean") {
      hasTools = showData.tools;
    }

    if (Array.isArray(showData.capabilities)) {
      const lowerCaps = showData.capabilities.map((c) => String(c).toLowerCase());
      if (lowerCaps.includes("vision") || lowerCaps.includes("image")) {
        hasVision = true;
      }
      if (lowerCaps.includes("tools") || lowerCaps.includes("tool_use")) {
        hasTools = true;
      }
    }

    if (showData.projector_info && typeof showData.projector_info === "object") {
      hasVision = true;
    }

    const families = Array.isArray(showData.details?.families)
      ? showData.details.families.map((f) => String(f).toLowerCase())
      : [];
    if (
      families.some((f) =>
        ["clip", "mllama", "qwen2vl", "qwen25vl", "llava", "vision"].includes(f)
      )
    ) {
      hasVision = true;
    }

    if (
      typeof showData.template === "string" &&
      /\.Tools|<tool_call>|\[AVAILABLE_TOOLS\]/.test(showData.template)
    ) {
      hasTools = true;
    }

    const directCtx =
      showData.context_window ?? showData.context_length ?? showData.num_ctx ?? null;
    if (typeof directCtx === "number" && Number.isFinite(directCtx) && directCtx > 0) {
      contextWindow = Math.round(directCtx);
    } else if (showData.model_info && typeof showData.model_info === "object") {
      for (const [k, v] of Object.entries(showData.model_info)) {
        if (
          k.toLowerCase().endsWith("context_length") &&
          typeof v === "number" &&
          Number.isFinite(v) &&
          v > 0
        ) {
          contextWindow = Math.round(v);
          break;
        }
      }
    }

    if (typeof showData.parameters === "string") {
      const ctxMatch = showData.parameters.match(/\bnum_ctx\s+(\d+)/i);
      if (ctxMatch) {
        const paramCtx = Number(ctxMatch[1]);
        if (Number.isFinite(paramCtx) && paramCtx > 0) {
          contextWindow = Math.round(paramCtx);
        }
      }
    }
  }

  return {
    id: modelId,
    name: modelId,
    modalities: hasVision ? ["text", "image"] : ["text"],
    vision: hasVision,
    supports_vision: hasVision,
    tools: hasTools,
    supports_tools: hasTools,
    context_window: contextWindow,
    num_ctx: contextWindow,
    locality: "local",
    cost_tier: "free",
  };
}

function extractOpenAiModelDescriptor(
  rawModel,
  fallbackCtx,
  { backend = "", presetSection = null, hasPreset = false } = {}
) {
  const id = String(rawModel?.id ?? rawModel?.name ?? "").trim();
  const normalizedBackend = String(backend || "").toLowerCase();
  const isLlamaServer = normalizedBackend === "llama-server" || normalizedBackend === "llamacpp";

  let explicitApiVision = false;
  let hasTools = Boolean(rawModel?.tools ?? rawModel?.capabilities?.tools ?? true);

  if (Array.isArray(rawModel?.modalities)) {
    const mods = rawModel.modalities.map((m) => String(m).toLowerCase());
    if (mods.includes("image") || mods.includes("vision")) {
      explicitApiVision = true;
    }
  }
  if (
    rawModel?.capabilities?.vision === true ||
    rawModel?.architecture?.modality?.includes?.("image") ||
    rawModel?.meta?.multimodal === true
  ) {
    explicitApiVision = true;
  }
  if (rawModel?.capabilities?.tools === false) {
    hasTools = false;
  }

  let hasVision;
  let visionNote;
  if (isLlamaServer) {
    hasVision = Boolean(explicitApiVision || (hasPreset && presetSection?.mmproj_exists));
    if (!hasVision && VISION_NAME_HINT_RE.test(id)) {
      visionNote = presetSection?.mmproj
        ? "Configured mmproj file not found on disk."
        : "No mmproj projector configured in llama_models_preset.";
    }
  } else {
    hasVision = Boolean(explicitApiVision || VISION_NAME_HINT_RE.test(id));
  }

  const candidateCtx =
    rawModel?.context_window ??
    rawModel?.context_length ??
    rawModel?.max_model_len ??
    rawModel?.meta?.n_ctx_train ??
    fallbackCtx;
  const contextWindow =
    typeof candidateCtx === "number" && Number.isFinite(candidateCtx) && candidateCtx > 0
      ? Math.round(candidateCtx)
      : fallbackCtx;

  const sizeBytes = Number(rawModel?.size ?? rawModel?.meta?.size ?? 0);
  const fileSizeMib =
    Number.isFinite(sizeBytes) && sizeBytes > 0
      ? Math.ceil(sizeBytes / (1024 * 1024))
      : undefined;
  const explicitVramMib =
    typeof rawModel?.vram_mib === "number" && Number.isFinite(rawModel.vram_mib) && rawModel.vram_mib > 0
      ? Math.round(rawModel.vram_mib)
      : undefined;
  const vramMib = isLlamaServer ? explicitVramMib : (explicitVramMib ?? fileSizeMib);
  const residentInVram = rawModel?.status?.value === "loaded" || Boolean(rawModel?.resident_in_vram);

  return {
    id,
    name: id,
    modalities: hasVision ? ["text", "image"] : ["text"],
    vision: hasVision,
    supports_vision: hasVision,
    ...(visionNote ? { vision_note: visionNote } : {}),
    tools: hasTools,
    supports_tools: hasTools,
    context_window: contextWindow,
    num_ctx: contextWindow,
    ...(vramMib !== undefined ? { vram_mib: vramMib } : {}),
    ...(fileSizeMib !== undefined ? { file_size_mib: fileSizeMib } : {}),
    ...(presetSection?.cpu_offload ? { cpu_offload: true } : {}),
    ...(presetSection?.spec_type ? { spec_type: presetSection.spec_type } : {}),
    resident_in_vram: residentInVram,
    locality: "local",
    cost_tier: "free",
  };
}

function buildEndpointSummary(target, extra) {
  const models = Array.isArray(extra.models) ? extra.models : [];
  const hasVision = models.some((m) => m.vision);
  const hasTools = models.some((m) => m.tools);
  const maxCtx =
    models.length > 0
      ? Math.max(...models.map((m) => m.context_window || target.num_ctx))
      : target.num_ctx;
  const isReachable = Boolean(extra.reachable);

  return {
    id: target.id,
    backend: target.backend,
    base_url: target.base_url,
    locality: "local",
    cost_tier: "free",
    reachable: isReachable,
    online: isReachable,
    cached: Boolean(extra.cached),
    aborted: Boolean(extra.aborted),
    latency_ms: extra.latency_ms ?? 0,
    error: extra.error ?? null,
    models,
    model_ids: models.map((m) => m.id),
    capabilities: {
      modalities: hasVision ? ["text", "image"] : ["text"],
      vision: hasVision,
      tools: hasTools,
      max_context_window: maxCtx,
      locality: "local",
      cost_tier: "free",
    },
  };
}

async function fetchJsonWithAbort(url, { method = "GET", body, signal, fetchImpl }) {
  const headers = body ? { "content-type": "application/json" } : undefined;
  const response = await safeFetch(
    url,
    {
      method,
      headers,
      body,
      signal,
    },
    { fetchImpl }
  );
  return response;
}

async function probeSingleLocalTarget(target, options) {
  const {
    parentSignal,
    useNegativeCache = true,
    fetchImpl,
    fsImpl = fs,
    timeoutMs = 1200,
    negativeCacheTtlMs = DEFAULT_NEGATIVE_CACHE_TTL_MS,
  } = options;

  const startedAt = Date.now();
  const cacheKey = target.base_url;

  const urlValidation = validateBaseUrl(target.base_url);
  if (!urlValidation.ok) {
    return buildEndpointSummary(target, {
      reachable: false,
      cached: false,
      aborted: false,
      latency_ms: Date.now() - startedAt,
      error: urlValidation.reason,
      models: [],
    });
  }

  // Never poison negative cache if parentSignal is already aborted (G9)
  if (parentSignal?.aborted) {
    return buildEndpointSummary(target, {
      reachable: false,
      cached: false,
      aborted: true,
      latency_ms: 0,
      error: "Probe cancelled via aborted parentSignal.",
      models: [],
    });
  }

  if (useNegativeCache) {
    const cachedUntil = negativeEndpointCache.get(cacheKey);
    if (typeof cachedUntil === "number" && startedAt < cachedUntil) {
      return buildEndpointSummary(target, {
        reachable: false,
        cached: true,
        aborted: false,
        latency_ms: 0,
        error: "Cached unreachable endpoint.",
        models: [],
      });
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    const timeoutErr = new Error(`Endpoint probe timed out after ${timeoutMs}ms`);
    timeoutErr.name = "AbortError";
    controller.abort(timeoutErr);
  }, timeoutMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }

  const onParentAbort = () => {
    const abortErr = new Error("Parent signal aborted");
    abortErr.name = "AbortError";
    controller.abort(abortErr);
  };
  if (parentSignal) {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  const isOllama =
    target.backend === "ollama" || /:11434(?:\/|$)/.test(target.base_url);

  try {
    if (isOllama) {
      const rootUrl = getRootOriginUrl(target.base_url);
      const tagsRes = await fetchJsonWithAbort(`${rootUrl}/api/tags`, {
        signal: controller.signal,
        fetchImpl,
      });

      if (!tagsRes.ok) {
        if (useNegativeCache && !parentSignal?.aborted) {
          negativeEndpointCache.set(cacheKey, Date.now() + negativeCacheTtlMs);
        }
        return buildEndpointSummary(target, {
          reachable: false,
          cached: false,
          aborted: false,
          latency_ms: Date.now() - startedAt,
          error: `HTTP ${tagsRes.status}`,
          models: [],
        });
      }

      const tagsJson = await tagsRes.json();
      negativeEndpointCache.delete(cacheKey);

      const rawList = Array.isArray(tagsJson?.models)
        ? tagsJson.models
        : Array.isArray(tagsJson?.data)
          ? tagsJson.data
          : [];

      const candidateNames = rawList
        .map((m) => String(m?.name ?? m?.model ?? m?.id ?? "").trim())
        .filter((id) => id.length > 0 && !EXCLUDED_LOCAL_MODEL_RE.test(id));
      const tagSizeByName = new Map();
      for (const m of rawList) {
        const mName = String(m?.name ?? m?.model ?? m?.id ?? "").trim();
        if (mName && typeof m?.size === "number" && m.size > 0) {
          tagSizeByName.set(mName, Math.ceil(m.size / (1024 * 1024)));
        }
      }

      const residentVramByName = new Map();
      try {
        const psRes = await fetchJsonWithAbort(`${rootUrl}/api/ps`, {
          signal: controller.signal,
          fetchImpl,
        });
        if (psRes?.ok) {
          const psJson = await psRes.json();
          const running = Array.isArray(psJson?.models) ? psJson.models : [];
          for (const rm of running) {
            const rName = String(rm?.name ?? rm?.model ?? "").trim();
            if (rName) {
              const vramBytes = Number(rm?.size_vram ?? rm?.size ?? 0);
              residentVramByName.set(
                rName,
                Number.isFinite(vramBytes) && vramBytes > 0 ? Math.ceil(vramBytes / (1024 * 1024)) : 0
              );
            }
          }
        }
      } catch {
        // /api/ps is optional; degrade gracefully
      }

      const models = await Promise.all(
        candidateNames.map(async (modelId) => {
          let cap;
          try {
            const showRes = await fetchJsonWithAbort(`${rootUrl}/api/show`, {
              method: "POST",
              body: JSON.stringify({ model: modelId, name: modelId }),
              signal: controller.signal,
              fetchImpl,
            });
            if (showRes.ok) {
              const showJson = await showRes.json();
              cap = extractOllamaShowCapabilities(modelId, showJson, target.num_ctx);
            }
          } catch {
            // Degrade gracefully when /api/show is unavailable for a model
          }
          if (!cap) {
            cap = extractOllamaShowCapabilities(modelId, null, target.num_ctx);
          }
          const residentVram = residentVramByName.get(modelId);
          const tagVram = tagSizeByName.get(modelId);
          const resolvedVram = residentVram && residentVram > 0 ? residentVram : tagVram;
          return {
            ...cap,
            ...(resolvedVram !== undefined ? { vram_mib: resolvedVram } : {}),
            resident_in_vram: residentVramByName.has(modelId),
          };
        })
      );

      return buildEndpointSummary(target, {
        reachable: true,
        cached: false,
        aborted: false,
        latency_ms: Date.now() - startedAt,
        error: null,
        models,
      });
    }

    // OpenAI-compatible local endpoints (llama-server :8080, lm-studio :1234, vllm :8000, opt-in magnitude :10100)
    let isMagnitudePort = false;
    try {
      const parsed = new URL(target.base_url || "");
      isMagnitudePort = isLoopbackUrl(target.base_url) && parsed.port === "10100";
    } catch {
      isMagnitudePort = false;
    }
    const isMagnitude =
      target.backend === "magnitude" || target.id === "magnitude" || isMagnitudePort;
    if (isMagnitude) {
      const rootUrl = getRootOriginUrl(target.base_url);
      const healthRes = await fetchJsonWithAbort(`${rootUrl}/health`, {
        signal: controller.signal,
        fetchImpl,
      });
      if (!healthRes.ok) {
        if (useNegativeCache && !parentSignal?.aborted) {
          negativeEndpointCache.set(cacheKey, Date.now() + negativeCacheTtlMs);
        }
        return buildEndpointSummary(target, {
          reachable: false,
          cached: false,
          aborted: false,
          latency_ms: Date.now() - startedAt,
          error: `HTTP ${healthRes.status} on /health`,
          models: [],
        });
      }
    }

    const v1Base = getOpenAiV1BaseUrl(target.base_url);
    const modelsRes = await fetchJsonWithAbort(`${v1Base}/models`, {
      signal: controller.signal,
      fetchImpl,
    });

    if (!modelsRes.ok) {
      if (useNegativeCache && !parentSignal?.aborted) {
        negativeEndpointCache.set(cacheKey, Date.now() + negativeCacheTtlMs);
      }
      return buildEndpointSummary(target, {
        reachable: false,
        cached: false,
        aborted: false,
        latency_ms: Date.now() - startedAt,
        error: `HTTP ${modelsRes.status}`,
        models: [],
      });
    }

    const data = await modelsRes.json();
    negativeEndpointCache.delete(cacheKey);

    const rawModels = Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.models)
        ? data.models
        : [];

    const preset = target.llama_models_preset
      ? parseLlamaModelsPreset(target.llama_models_preset, { fsImpl })
      : null;

    const models = rawModels
      .filter((item) => {
        const id = String(item?.id ?? item?.name ?? "").trim();
        return id.length > 0 && !EXCLUDED_LOCAL_MODEL_RE.test(id);
      })
      .map((item) => {
        const id = String(item?.id ?? item?.name ?? "").trim();
        const desc = extractOpenAiModelDescriptor(item, target.num_ctx, {
          backend: target.backend,
          presetSection: preset?.sections?.[id] ?? null,
          hasPreset: Boolean(preset),
        });
        if (isMagnitude && desc.context_window > 30000) {
          desc.context_window = 30000;
          desc.num_ctx = 30000;
        }
        return desc;
      });

    return buildEndpointSummary(target, {
      reachable: true,
      cached: false,
      aborted: false,
      latency_ms: Date.now() - startedAt,
      error: null,
      models,
    });
  } catch (err) {
    const aborted = isAbortLikeError(err, parentSignal) || controller.signal.aborted;
    // CRITICAL G9: NEVER cache negative results on AbortError or aborted parentSignal
    if (!aborted && useNegativeCache) {
      negativeEndpointCache.set(cacheKey, Date.now() + negativeCacheTtlMs);
    }
    return buildEndpointSummary(target, {
      reachable: false,
      cached: false,
      aborted,
      latency_ms: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
      models: [],
    });
  } finally {
    clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
}

/**
 * Non-blocking discovery probes for local inference servers:
 * llama-server (:8080), ollama (:11434 /api/tags + /api/show), lm-studio (:1234), and vllm (:8000).
 * Never caches negative results on AbortError or aborted parentSignal (G9).
 *
 * @param {object} config
 * @param {{
 *   parentSignal?: AbortSignal,
 *   useNegativeCache?: boolean,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   negativeCacheTtlMs?: number,
 *   includeStandardDefaults?: boolean,
 *   env?: Record<string, string | undefined>
 * }} options
 * @returns {Promise<Array<object>>}
 */
export async function probeLocalEndpoints(config = {}, options = {}) {
  const includeStandardDefaults = options.includeStandardDefaults !== false;
  const targets = buildCandidateTargets(config, includeStandardDefaults);
  const offline = isOfflineMode({ config, env: options.env ?? process.env });
  const privacyMode = String(config?.privacy_mode ?? "local-only")
    .trim()
    .toLowerCase()
    .replace(/-/g, "_");
  // Air-gap: in offline or local-only (or unrecognised) privacy mode, never contact non-loopback hosts,
  // not even for discovery, so the user's IP and connection are not revealed to a remote endpoint.
  const loopbackOnly = offline || (privacyMode !== "hybrid" && privacyMode !== "cloud");
  return Promise.all(
    targets.map((target) => {
      if (loopbackOnly && !isLoopbackUrl(target.base_url)) {
        return buildEndpointSummary(target, {
          reachable: false,
          cached: false,
          aborted: false,
          latency_ms: 0,
          error: offline
            ? "Skipped: non-loopback backend is not probed while offline mode (FUSION_OFFLINE=1) is active."
            : `Skipped: non-loopback backend is not probed while privacy_mode="${config?.privacy_mode ?? "local-only"}".`,
          models: [],
        });
      }
      return probeSingleLocalTarget(target, options);
    })
  );
}
