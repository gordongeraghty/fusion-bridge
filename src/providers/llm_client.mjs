import fs from "node:fs";
import { formatUpstreamServerError, sanitizeErrorBody, sanitizeModelOutput } from "../safety/fence.mjs";
import { readVerifiedFile, validateLocalFilePath } from "../safety/path_guard.mjs";
import { safeFetch, validateBaseUrl } from "../safety/ssrf.mjs";
import { getLocalRunawayTokenCeiling } from "../router/routing_policy.mjs";
import { buildLocalInferenceGuardParams, getRootUrl } from "./local_manager.mjs";

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

function hasPositiveTokenLimit(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function normalizeSanitizedText(res) {
  if (typeof res === "string") return res;
  if (res && typeof res === "object" && typeof res.text === "string") return res.text;
  return String(res ?? "");
}

function assertValidUrl(rawUrl, validateFn) {
  const res = validateFn(rawUrl);
  if (res && typeof res === "object" && "ok" in res && !res.ok) {
    throw new Error(res.reason || `Invalid base URL: ${rawUrl}`);
  }
}

/**
 * Estimates conservative USD cost for a request based on locality, cost_tier, and token counts.
 */
export function estimateRequestCostUsd({
  locality = "local",
  costTier = "free",
  promptTokens = 0,
  completionTokens = 0,
  inputChars = 0,
  maxTokens = 0,
} = {}) {
  if (locality === "local" || costTier === "free") {
    return 0;
  }
  const estPrompt = promptTokens > 0 ? promptTokens : Math.ceil(inputChars / 4);
  const defaultMaxTokens = locality === "cloud" ? 4096 : 2048;
  const effectiveMaxTokens =
    typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
      ? maxTokens
      : defaultMaxTokens;
  const estCompletion = completionTokens > 0 ? completionTokens : effectiveMaxTokens;

  // Conservative blended $/1M token pricing estimates
  const rates =
    costTier === "frontier"
      ? { inputPerM: 3.0, outputPerM: 15.0 }
      : { inputPerM: 0.4, outputPerM: 1.6 };

  const cost = (estPrompt / 1_000_000) * rates.inputPerM + (estCompletion / 1_000_000) * rates.outputPerM;
  return Number(cost.toFixed(6));
}

function hasValidImageMagicBytes(rawBytes, mimeType) {
  if (!rawBytes || typeof rawBytes.length !== "number") {
    return false;
  }
  const bytes = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  switch (mimeType) {
    case "image/png":
      return (
        bytes.length >= 4 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47
      );
    case "image/jpeg":
      return (
        bytes.length >= 3 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8 &&
        bytes[2] === 0xff
      );
    case "image/gif":
      return (
        bytes.length >= 6 &&
        /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii"))
      );
    case "image/webp":
      return (
        bytes.length >= 12 &&
        bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
        bytes.subarray(8, 12).toString("ascii") === "WEBP"
      );
    default:
      return false;
  }
}

/**
 * Loads and validates optional image attachments (path-guarded local file or base64 data).
 */
const FALLBACK_COST_RANK = { free: 0, low: 1, frontier: 2 };

/**
 * The fallback model is dispatched under the primary model's airlock/budget decision, so it may
 * only run when it is no more expensive than the primary. An unknown cloud fallback tier is
 * treated as "frontier" (fail closed); local fallbacks inherit the primary (free) tier.
 *
 * @param {{ costTier: string, fallbackCostTier?: string | null, locality: string }} params
 * @returns {boolean}
 */
export function isFallbackCostAuthorized({ costTier, fallbackCostTier, locality }) {
  const primaryRank = FALLBACK_COST_RANK[costTier] ?? Number.MAX_SAFE_INTEGER;
  const effectiveFallbackTier =
    typeof fallbackCostTier === "string" && fallbackCostTier.length > 0
      ? fallbackCostTier
      : locality === "local"
        ? costTier
        : "frontier";
  const fallbackRank = FALLBACK_COST_RANK[effectiveFallbackTier] ?? Number.MAX_SAFE_INTEGER;
  return fallbackRank <= primaryRank;
}

export function normalizeImageAttachments(images = [], deps = {}) {
  if (!Array.isArray(images) || images.length === 0) {
    return [];
  }
  const validatePathImpl = deps.validateLocalFilePath || validateLocalFilePath;
  const fsImpl = deps.fs || fs;
  const pathOptions = deps.pathGuardOptions || {};
  const normalized = [];

  for (let i = 0; i < images.length; i += 1) {
    const img = images[i];
    if (!img || typeof img !== "object") {
      throw new Error(`images[${i}] must be an object with "path" or "data".`);
    }

    if (typeof img.path === "string" && img.path.trim().length > 0) {
      const check = validatePathImpl(img.path, {
        ...pathOptions,
        allowImagesOnly: true,
        mustExist: true,
      });
      if (!check?.ok || !check.resolvedPath) {
        throw new Error(
          `Image path rejected for images[${i}]: ${check?.reason || "invalid or unauthorized path"}`
        );
      }
      const detectedMimeType =
        typeof check.mimeType === "string" ? check.mimeType.trim().toLowerCase() : "";
      if (!ALLOWED_IMAGE_MIME_TYPES.has(detectedMimeType)) {
        throw new Error(
          `Unsupported image MIME type "${detectedMimeType || "unknown"}" for images[${i}].`
        );
      }
      if (typeof img.mime_type === "string" && img.mime_type.trim().length > 0) {
        const declaredMimeType = img.mime_type.trim().toLowerCase();
        if (declaredMimeType !== detectedMimeType) {
          throw new Error(
            `Image MIME type mismatch for images[${i}]: declared "${declaredMimeType}" does not match file type "${detectedMimeType}".`
          );
        }
      }
      const hasFdOps =
        typeof fsImpl.openSync === "function" &&
        typeof fsImpl.fstatSync === "function" &&
        typeof fsImpl.readSync === "function" &&
        typeof fsImpl.closeSync === "function";
      const rawBytes = hasFdOps
        ? readVerifiedFile(fsImpl, check.resolvedPath, {
            label: `images[${i}]`,
            maxFileBytes: MAX_IMAGE_BYTES,
            remainingTotalBytes: MAX_IMAGE_BYTES,
            maxTotalBytes: MAX_IMAGE_BYTES,
            resolvedRoots: check.resolvedRoots,
            revalidate: () =>
              validatePathImpl(img.path, {
                ...pathOptions,
                allowImagesOnly: true,
                mustExist: true,
              }),
          })
        : (() => {
            const stat = fsImpl.statSync(check.resolvedPath);
            if (stat.size > MAX_IMAGE_BYTES) {
              throw new Error(`images[${i}] exceeds maximum size of ${MAX_IMAGE_BYTES} bytes.`);
            }
            return fsImpl.readFileSync(check.resolvedPath);
          })();
      if (!hasValidImageMagicBytes(rawBytes, detectedMimeType)) {
        throw new Error(
          `Image file content does not match "${detectedMimeType}" magic bytes for images[${i}].`
        );
      }
      normalized.push({
        base64: rawBytes.toString("base64"),
        mimeType: detectedMimeType,
        source: "path",
      });
      continue;
    }

    if (typeof img.data === "string" && img.data.trim().length > 0) {
      let rawData = img.data.trim();
      let mimeType = img.mime_type ? img.mime_type.trim().toLowerCase() : "";
      const dataUrlMatch = rawData.match(/^data:([^;]+);base64,(.+)$/i);
      if (dataUrlMatch) {
        mimeType = mimeType || dataUrlMatch[1].toLowerCase();
        rawData = dataUrlMatch[2];
      }
      mimeType = mimeType || "image/png";
      if (!ALLOWED_IMAGE_MIME_TYPES.has(mimeType)) {
        throw new Error(`Unsupported image MIME type "${mimeType}" for images[${i}].`);
      }
      const cleanedBase64 = rawData.replace(/\s+/g, "");
      if (
        !cleanedBase64 ||
        cleanedBase64.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanedBase64)
      ) {
        throw new Error(`images[${i}] contains invalid base64 characters.`);
      }
      const approxBytes = Math.floor((cleanedBase64.length * 3) / 4);
      if (approxBytes > MAX_IMAGE_BYTES) {
        throw new Error(`images[${i}] base64 payload exceeds maximum size.`);
      }
      const decodedBytes = Buffer.from(cleanedBase64, "base64");
      if (decodedBytes.length === 0 || decodedBytes.length > MAX_IMAGE_BYTES) {
        throw new Error(`images[${i}] base64 payload is empty or exceeds maximum size.`);
      }
      if (!hasValidImageMagicBytes(decodedBytes, mimeType)) {
        throw new Error(
          `Image base64 content does not match "${mimeType}" magic bytes for images[${i}].`
        );
      }
      normalized.push({
        base64: cleanedBase64,
        mimeType,
        source: "base64",
      });
      continue;
    }

    throw new Error(`images[${i}] must specify either a local "path" or base64 "data".`);
  }

  return normalized;
}

function createLinkedController(timeoutMs, parentSignal) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    const timeoutErr = new Error(`LLM request timed out after ${timeoutMs}ms`);
    timeoutErr.name = "TimeoutError";
    timeoutErr.code = "LLM_TIMEOUT";
    timeoutErr.aborted = false;
    controller.abort(timeoutErr);
  }, timeoutMs);
  const onParentAbort = () =>
    controller.abort(parentSignal.reason || new Error("Request cancelled"));

  if (parentSignal) {
    if (parentSignal.aborted) {
      clearTimeout(timer);
      const abortErr = new Error("Request cancelled");
      abortErr.name = "AbortError";
      abortErr.aborted = true;
      throw abortErr;
    }
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup() {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}

function classifyAbortOrTimeout(err, { linked, parentSignal, timeoutMs }) {
  if (parentSignal?.aborted) {
    const abortErr = err instanceof Error ? err : new Error(String(err || "Request cancelled"));
    abortErr.name = "AbortError";
    abortErr.aborted = true;
    return abortErr;
  }
  if (linked.isTimedOut() || (linked.signal.aborted && !parentSignal?.aborted)) {
    const timeoutErr = new Error(
      err instanceof Error && /timed out/i.test(err.message)
        ? err.message
        : `LLM request timed out after ${timeoutMs}ms`
    );
    timeoutErr.name = "TimeoutError";
    timeoutErr.code = "LLM_TIMEOUT";
    timeoutErr.aborted = false;
    return timeoutErr;
  }
  return err;
}

export function parseRetryAfterMs(headers, now = Date.now()) {
  if (!headers) return null;
  let raw = null;
  if (typeof headers.get === "function") {
    raw = headers.get("retry-after");
  } else if (typeof headers === "object") {
    raw = headers["retry-after"] ?? headers["Retry-After"] ?? null;
  }
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return null;
  }
  const trimmed = raw.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - now);
  }
  return null;
}

function createHttpError(status, endpoint, model, rawBody, sanitizeErrFn, headers = null) {
  const cleanBody =
    status >= 500
      ? formatUpstreamServerError(status)
      : normalizeSanitizedText(sanitizeErrFn(rawBody, 300));
  const err = new Error(`HTTP ${status} from ${endpoint} (${model}): ${cleanBody}`);
  err.status = status;
  err.rawErrorBody = cleanBody;
  const retryAfterMs = parseRetryAfterMs(headers);
  if (retryAfterMs !== null) {
    err.retryAfterMs = retryAfterMs;
  }
  return err;
}

function extractOpenAICompatibleUsage(data) {
  const promptRaw =
    data?.usage?.prompt_tokens ??
    data?.usage?.input_tokens ??
    data?.timings?.prompt_n ??
    data?.prompt_eval_count ??
    0;
  const completionRaw =
    data?.usage?.completion_tokens ??
    data?.usage?.output_tokens ??
    data?.timings?.predicted_n ??
    data?.eval_count ??
    0;
  return {
    promptTokens: Math.max(0, Number(promptRaw) || 0),
    completionTokens: Math.max(0, Number(completionRaw) || 0),
  };
}

// Claude 4.7+ answers HTTP 400 when a request sets a custom temperature. OpenAI says to leave it out for reasoning models.
const CLAUDE_FIXED_TEMPERATURE_RE = /claude-(?:fable|mythos|opus-4-[7-9]|(?:opus|sonnet|haiku)-[5-9])/i;
const OPENAI_FIXED_TEMPERATURE_RE = /(?:^|\/)(?:gpt-[5-9]|o\d)/i;
const OPENAI_REASONING_EFFORT_MODELS = new Set(["gpt-6-luna", "gpt-6.2-sol"]);
const OPENAI_DEEP_MAX_TOKENS = 16000;
const OPENAI_DEEP_TIMEOUT_MS = 300000;
const OPENAI_DEFAULT_MAX_TOKENS = 4096;
const OPENAI_DEFAULT_TIMEOUT_MS = 150000;

export function isOpenAIReasoningEffortModel({ provider = "", locality = "", model = "" } = {}) {
  return (
    String(provider || "").toLowerCase() === "openai" &&
    locality === "cloud" &&
    OPENAI_REASONING_EFFORT_MODELS.has(String(model || "").trim())
  );
}

/**
 * Resolves OpenAI cloud reasoning_effort, output token limit, and timeout for gpt-6-luna and gpt-6.2-sol.
 * Returns null for all other providers, localities, and models.
 */
export function resolveOpenAIReasoningPlan({
  toolName = "fusion_delegate",
  requestedTier = "auto",
  effectiveTier = "fast",
  provider = "",
  locality = "",
  model = "",
} = {}) {
  if (!isOpenAIReasoningEffortModel({ provider, locality, model })) {
    return null;
  }
  const activeModel = String(model || "").trim();
  if (activeModel === "gpt-6.2-sol") {
    return {
      effort: "high",
      maxTokens: OPENAI_DEEP_MAX_TOKENS,
      timeoutMs: OPENAI_DEEP_TIMEOUT_MS,
    };
  }
  // gpt-6-luna
  if (requestedTier === "fast") {
    return {
      effort: "low",
      maxTokens: OPENAI_DEFAULT_MAX_TOKENS,
      timeoutMs: OPENAI_DEFAULT_TIMEOUT_MS,
    };
  }
  if (requestedTier === "auto" && effectiveTier === "fast") {
    return {
      effort: null,
      maxTokens: OPENAI_DEFAULT_MAX_TOKENS,
      timeoutMs: OPENAI_DEFAULT_TIMEOUT_MS,
    };
  }
  if (effectiveTier === "deep") {
    if (toolName === "fusion_critique") {
      return {
        effort: "medium",
        maxTokens: OPENAI_DEFAULT_MAX_TOKENS,
        timeoutMs: OPENAI_DEFAULT_TIMEOUT_MS,
      };
    }
    return {
      effort: "high",
      maxTokens: OPENAI_DEEP_MAX_TOKENS,
      timeoutMs: OPENAI_DEEP_TIMEOUT_MS,
    };
  }
  return {
    effort: null,
    maxTokens: OPENAI_DEFAULT_MAX_TOKENS,
    timeoutMs: OPENAI_DEFAULT_TIMEOUT_MS,
  };
}

export function nextOpenAIRetryEffort(effort) {
  if (effort === "high") return "medium";
  return "low";
}

export function isOpenRouterEndpoint(rawUrl) {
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

async function callOpenAICompatible({
  baseUrl,
  apiKey,
  model,
  systemPrompt,
  userPrompt,
  images,
  timeoutMs,
  maxTokens,
  temperature,
  isCloudOpenAI,
  isLlamaRouter,
  backend,
  tier,
  disableThinking,
  reasoningEffort = null,
  openaiReasoningEffort = null,
  omitReasoningEffort = false,
  dataRetention = null,
  enforceZdr = false,
  useLegacyMaxTokens,
  responseFormat = null,
  omitResponseFormat = false,
  parallelToolCalls = null,
  parentSignal,
  safeFetchImpl,
  sanitizeErrFn,
}) {
  const linked = createLinkedController(timeoutMs, parentSignal);
  try {
    const headers = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const userContent =
      images.length > 0
        ? [
            { type: "text", text: userPrompt },
            ...images.map((img) => ({
              type: "image_url",
              image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
            })),
          ]
        : userPrompt;

    const payload = {
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent },
      ],
    };
    if (!isCloudOpenAI || !OPENAI_FIXED_TEMPERATURE_RE.test(model)) {
      payload.temperature = temperature;
    }

    if (hasPositiveTokenLimit(maxTokens)) {
      if (isCloudOpenAI && !useLegacyMaxTokens) {
        payload.max_completion_tokens = maxTokens;
      } else {
        payload.max_tokens = maxTokens;
      }
    }

    if (
      isCloudOpenAI &&
      !omitReasoningEffort &&
      OPENAI_REASONING_EFFORT_MODELS.has(String(model || "").trim()) &&
      typeof openaiReasoningEffort === "string" &&
      openaiReasoningEffort.length > 0
    ) {
      payload.reasoning_effort = openaiReasoningEffort;
    }

    if (isLlamaRouter || String(backend).toLowerCase() === "strata") {
      const guards = buildLocalInferenceGuardParams({
        backend,
        model,
        tier,
        isLlamaRouter,
        disableThinking,
        reasoningEffort,
      });
      Object.assign(payload, guards);
      if (isLlamaRouter && responseFormat === "json") {
        payload.cache_prompt = false;
      }
    }

    if (responseFormat === "json" && !omitResponseFormat) {
      payload.response_format = { type: "json_object" };
    }
    if (parallelToolCalls === false) {
      payload.parallel_tool_calls = false;
    }

    if (isOpenRouterEndpoint(baseUrl)) {
      if (enforceZdr === true) {
        payload.provider = { zdr: true, data_collection: "deny" };
      } else if (dataRetention === "no_training") {
        payload.provider = { data_collection: "deny" };
      }
    }

    const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const res = await safeFetchImpl(endpoint, {
      method: "POST",
      headers,
      signal: linked.signal,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errBody = res.status >= 500 ? "" : await res.text().catch(() => "");
      if (res.status >= 500) {
        await res.body?.cancel?.().catch(() => {});
      }
      throw createHttpError(res.status, endpoint, model, errBody, sanitizeErrFn, res.headers);
    }

    const data = await res.json();
    const choice = data?.choices?.[0];
    const rawText = typeof choice?.message?.content === "string" ? choice.message.content.trim() : "";
    const finishReason = choice?.finish_reason || "";
    const reasoningExhausted = !rawText && finishReason === "length";

    return {
      model: data?.model || model,
      text: rawText,
      finishReason,
      reasoningExhausted,
      usage: extractOpenAICompatibleUsage(data),
    };
  } catch (err) {
    throw classifyAbortOrTimeout(err, { linked, parentSignal, timeoutMs });
  } finally {
    linked.cleanup();
  }
}

async function callAnthropic({
  baseUrl,
  apiKey,
  model,
  systemPrompt,
  userPrompt,
  images,
  timeoutMs,
  maxTokens,
  temperature,
  parentSignal,
  safeFetchImpl,
  sanitizeErrFn,
}) {
  const linked = createLinkedController(timeoutMs, parentSignal);
  try {
    const headers = {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
    };
    if (apiKey) headers["x-api-key"] = apiKey;

    const userContent =
      images.length > 0
        ? [
            ...images.map((img) => ({
              type: "image",
              source: { type: "base64", media_type: img.mimeType, data: img.base64 },
            })),
            { type: "text", text: userPrompt },
          ]
        : userPrompt;

    const payload = {
      model,
      max_tokens: hasPositiveTokenLimit(maxTokens) ? maxTokens : 4096,
      system: systemPrompt,
      messages: [{ role: "user", content: userContent }],
    };
    if (!CLAUDE_FIXED_TEMPERATURE_RE.test(model)) {
      payload.temperature = temperature;
    }

    const endpoint = `${baseUrl.replace(/\/+$/, "")}/messages`;
    const res = await safeFetchImpl(endpoint, {
      method: "POST",
      headers,
      signal: linked.signal,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errBody = res.status >= 500 ? "" : await res.text().catch(() => "");
      if (res.status >= 500) {
        await res.body?.cancel?.().catch(() => {});
      }
      throw createHttpError(res.status, endpoint, model, errBody, sanitizeErrFn, res.headers);
    }

    const data = await res.json();
    const blocks = Array.isArray(data?.content) ? data.content : [];
    const rawText = blocks
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n")
      .trim();
    const rawFinishReason = data?.stop_reason || "";
    const reasoningExhausted = !rawText && rawFinishReason === "max_tokens";
    const finishReason = rawFinishReason === "max_tokens" ? "length" : rawFinishReason;

    return {
      model: data?.model || model,
      text: rawText,
      finishReason,
      reasoningExhausted,
      usage: {
        promptTokens: Number(data?.usage?.input_tokens ?? 0),
        completionTokens: Number(data?.usage?.output_tokens ?? 0),
      },
    };
  } catch (err) {
    throw classifyAbortOrTimeout(err, { linked, parentSignal, timeoutMs });
  } finally {
    linked.cleanup();
  }
}

async function callGemini({
  baseUrl,
  apiKey,
  model,
  systemPrompt,
  userPrompt,
  images,
  timeoutMs,
  maxTokens,
  temperature,
  geminiCacheControlMode = null,
  thinkingLevel = null,
  clampHydrogenThinking = true,
  parentSignal,
  safeFetchImpl,
  sanitizeErrFn,
}) {
  const linked = createLinkedController(timeoutMs, parentSignal);
  try {
    const headers = { "Content-Type": "application/json" };
    if (apiKey) headers["x-goog-api-key"] = apiKey;

    const parts = [
      { text: userPrompt },
      ...images.map((img) => ({
        inline_data: { mime_type: img.mimeType, data: img.base64 },
      })),
    ];

    const generationConfig = {
      temperature,
      ...(hasPositiveTokenLimit(maxTokens) ? { maxOutputTokens: maxTokens } : {}),
    };
    if (/gemini-4-hydrogen/i.test(String(model || "")) && clampHydrogenThinking !== false) {
      const clamped = String(thinkingLevel || "").toUpperCase() === "LOW" ? "LOW" : "MEDIUM";
      generationConfig.thinkingConfig = { thinkingLevel: clamped };
    } else if (thinkingLevel) {
      generationConfig.thinkingConfig = { thinkingLevel: String(thinkingLevel).toUpperCase() };
    }

    const payload = {
      system_instruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts }],
      generationConfig,
    };
    if (geminiCacheControlMode) {
      payload.cacheControl = { mode: String(geminiCacheControlMode).toUpperCase() };
    }

    const endpoint = `${baseUrl.replace(/\/+$/, "")}/models/${encodeURIComponent(model)}:generateContent`;
    const res = await safeFetchImpl(endpoint, {
      method: "POST",
      headers,
      signal: linked.signal,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errBody = res.status >= 500 ? "" : await res.text().catch(() => "");
      if (res.status >= 500) {
        await res.body?.cancel?.().catch(() => {});
      }
      throw createHttpError(res.status, endpoint, model, errBody, sanitizeErrFn, res.headers);
    }

    const data = await res.json();
    const candidate = data?.candidates?.[0];
    const respParts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const rawText = respParts
      .filter((p) => typeof p?.text === "string" && !p?.thought)
      .map((p) => p.text)
      .join("\n")
      .trim();
    const rawFinishReason = candidate?.finishReason || "";
    const reasoningExhausted = !rawText && rawFinishReason === "MAX_TOKENS";
    const finishReason = rawFinishReason === "MAX_TOKENS" ? "length" : rawFinishReason;

    return {
      model,
      text: rawText,
      finishReason,
      reasoningExhausted,
      usage: {
        promptTokens: Number(data?.usageMetadata?.promptTokenCount ?? 0),
        completionTokens: Number(data?.usageMetadata?.candidatesTokenCount ?? 0),
      },
    };
  } catch (err) {
    throw classifyAbortOrTimeout(err, { linked, parentSignal, timeoutMs });
  } finally {
    linked.cleanup();
  }
}

async function callOllamaNative({
  baseUrl,
  model,
  systemPrompt,
  userPrompt,
  images,
  timeoutMs,
  maxTokens,
  temperature,
  numCtx,
  keepAlive,
  disableThinking,
  responseFormat = null,
  parentSignal,
  safeFetchImpl,
  sanitizeErrFn,
}) {
  const linked = createLinkedController(timeoutMs, parentSignal);
  try {
    const rootUrl = getRootUrl(baseUrl);
    const userMessage = { role: "user", content: userPrompt };
    if (images.length > 0) {
      userMessage.images = images.map((img) => img.base64);
    }

    const payload = {
      model,
      stream: false,
      keep_alive: keepAlive ?? "5m",
      messages: [
        { role: "system", content: systemPrompt },
        userMessage,
      ],
      options: {
        num_ctx: numCtx || 32768,
        ...(hasPositiveTokenLimit(maxTokens) ? { num_predict: maxTokens } : {}),
        temperature,
      },
    };

    if (disableThinking) {
      payload.think = false;
    } else if (/qwen3\.8|qwen4/i.test(model)) {
      payload.think = true;
    }

    if (responseFormat === "json") {
      payload.format = "json";
    }

    const endpoint = `${rootUrl}/api/chat`;
    const res = await safeFetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: linked.signal,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errBody = res.status >= 500 ? "" : await res.text().catch(() => "");
      if (res.status >= 500) {
        await res.body?.cancel?.().catch(() => {});
      }
      throw createHttpError(res.status, endpoint, model, errBody, sanitizeErrFn, res.headers);
    }

    const data = await res.json();
    const rawText = typeof data?.message?.content === "string" ? data.message.content.trim() : "";
    const finishReason = data?.done_reason || "";
    const reasoningExhausted = !rawText && finishReason === "length";

    return {
      model: data?.model || model,
      text: rawText,
      finishReason,
      reasoningExhausted,
      usage: {
        promptTokens: Number(data?.prompt_eval_count ?? 0),
        completionTokens: Number(data?.eval_count ?? 0),
      },
    };
  } catch (err) {
    throw classifyAbortOrTimeout(err, { linked, parentSignal, timeoutMs });
  } finally {
    linked.cleanup();
  }
}

/**
 * Agnostic LLM invocation supporting OpenAI-compatible, Anthropic, Gemini, and Ollama APIs,
 * text + image payloads, reasoning-token exhaustion retry, and 400/404 model fallback (G5, G7, G8, G10).
 */
export async function callLlm(request, deps = {}) {
  const safeFetchImpl = deps.safeFetch || safeFetch;
  const validateBaseUrlImpl = deps.validateBaseUrl || validateBaseUrl;
  const sanitizeOutputImpl = deps.sanitizeModelOutput || sanitizeModelOutput;
  const sanitizeErrImpl = deps.sanitizeErrorBody || sanitizeErrorBody;

  const {
    provider = "openai",
    backend = provider,
    baseUrl,
    apiKey = "",
    model,
    fallbackModel = "",
    fallbackCostTier = null,
    systemPrompt = "",
    userPrompt = "",
    images = [],
    locality = "local",
    costTier = "free",
    tier = "fast",
    timeoutMs = 150000,
    maxTokens: rawMaxTokens,
    routingPolicy = null,
    temperature = 0.1,
    numCtx = 32768,
    keepAlive = "5m",
    disableThinking = false,
    dataRetention = null,
    enforceZdr = false,
    geminiCacheControlMode = null,
    thinkingLevel = null,
    reasoningEffort = null,
    openaiReasoningEffort = null,
    clampHydrogenThinking = true,
    responseFormat = null,
    parallelToolCalls = null,
    maxCostUsd = null,
    spentCostUsd = 0,
    signal = null,
  } = request;

  assertValidUrl(baseUrl, validateBaseUrlImpl);
  const normalizedImages = normalizeImageAttachments(images, deps);
  const startedAt = Date.now();
  const inputChars = systemPrompt.length + userPrompt.length;
  const normalizedProvider = String(provider || backend || "openai").toLowerCase();
  const isPaidRequest = locality !== "local" && costTier !== "free";
  const resolveModelMaxTokens = (targetModel) =>
    hasPositiveTokenLimit(rawMaxTokens)
      ? rawMaxTokens
      : normalizedProvider === "anthropic"
        ? 4096
        : locality === "local"
          ? (getLocalRunawayTokenCeiling(targetModel, routingPolicy || undefined) ?? undefined)
          : isPaidRequest
            ? 4096
            : undefined;
  // Anthropic always requires max_tokens. Free and local models otherwise have no default output limit (except configured local runaway ceilings); paid routes keep 4096.
  const maxTokens = resolveModelMaxTokens(model);
  const hasBudgetCap =
    isPaidRequest && typeof maxCostUsd === "number" && Number.isFinite(maxCostUsd);
  const baseSpentCostUsd =
    typeof spentCostUsd === "number" && Number.isFinite(spentCostUsd) && spentCostUsd > 0
      ? spentCostUsd
      : 0;
  let budgetTrackedCostUsd = 0;
  let actualSpentCostUsd = 0;

  const estimateWorstCase = (activeMaxTokens) =>
    estimateRequestCostUsd({
      locality,
      costTier,
      inputChars,
      maxTokens: activeMaxTokens,
    });

  const assertBudgetForDispatch = (activeMaxTokens, phase) => {
    const nextWorstCaseCost = estimateWorstCase(activeMaxTokens);
    if (!hasBudgetCap) {
      return nextWorstCaseCost;
    }
    const projectedTotal = Number(
      (baseSpentCostUsd + budgetTrackedCostUsd + nextWorstCaseCost).toFixed(6)
    );
    if (projectedTotal > maxCostUsd + 1e-9) {
      const err = new Error(
        `Budget cap exceeded before ${phase}: projected cumulative cost $${projectedTotal.toFixed(6)} exceeds max_cost_usd $${maxCostUsd.toFixed(6)}.`
      );
      err.code = "BUDGET_CAP_EXCEEDED";
      err.projectedCostUsd = projectedTotal;
      err.maxCostUsd = maxCostUsd;
      err.spentCostUsd = Number(actualSpentCostUsd.toFixed(6));
      throw err;
    }
    return nextWorstCaseCost;
  };

  const isLlamaRouter =
    normalizedProvider === "llama-server" ||
    normalizedProvider === "llamacpp" ||
    String(backend).toLowerCase() === "llama-server" ||
    String(backend).toLowerCase() === "llamacpp";

  const isOpenAICompatible =
    normalizedProvider !== "anthropic" &&
    normalizedProvider !== "gemini" &&
    normalizedProvider !== "ollama";

  const dispatchOnce = async ({
    activeModel,
    activeMaxTokens,
    activeDisableThinking,
    activeOpenAIEffort = openaiReasoningEffort,
    useLegacyMaxTokens = false,
    omitResponseFormat = false,
    omitReasoningEffort = false,
  }) => {
    if (normalizedProvider === "anthropic") {
      return callAnthropic({
        baseUrl,
        apiKey,
        model: activeModel,
        systemPrompt,
        userPrompt,
        images: normalizedImages,
        timeoutMs,
        maxTokens: activeMaxTokens,
        temperature,
        parentSignal: signal,
        safeFetchImpl,
        sanitizeErrFn: sanitizeErrImpl,
      });
    }
    if (normalizedProvider === "gemini") {
      return callGemini({
        baseUrl,
        apiKey,
        model: activeModel,
        systemPrompt,
        userPrompt,
        images: normalizedImages,
        timeoutMs,
        maxTokens: activeMaxTokens,
        temperature,
        geminiCacheControlMode,
        thinkingLevel,
        clampHydrogenThinking,
        parentSignal: signal,
        safeFetchImpl,
        sanitizeErrFn: sanitizeErrImpl,
      });
    }
    if (normalizedProvider === "ollama") {
      return callOllamaNative({
        baseUrl,
        model: activeModel,
        systemPrompt,
        userPrompt,
        images: normalizedImages,
        timeoutMs,
        maxTokens: activeMaxTokens,
        temperature,
        numCtx,
        keepAlive,
        disableThinking: activeDisableThinking,
        responseFormat,
        parentSignal: signal,
        safeFetchImpl,
        sanitizeErrFn: sanitizeErrImpl,
      });
    }
    return callOpenAICompatible({
      baseUrl,
      apiKey,
      model: activeModel,
      systemPrompt,
      userPrompt,
      images: normalizedImages,
      timeoutMs,
      maxTokens: activeMaxTokens,
      temperature,
      isCloudOpenAI: normalizedProvider === "openai" && locality === "cloud",
      isLlamaRouter,
      backend,
      tier,
      disableThinking: activeDisableThinking,
      reasoningEffort,
      openaiReasoningEffort: isOpenAIReasoningEffortModel({
        provider: normalizedProvider,
        locality,
        model: activeModel,
      })
        ? activeOpenAIEffort
        : null,
      omitReasoningEffort,
      dataRetention,
      enforceZdr,
      useLegacyMaxTokens,
      responseFormat,
      omitResponseFormat,
      parallelToolCalls,
      parentSignal: signal,
      safeFetchImpl,
      sanitizeErrFn: sanitizeErrImpl,
    });
  };

  let response;
  let fallbackUsed = false;
  let reasoningRetryUsed = false;
  let useLegacyMaxTokens = false;
  let omitResponseFormat = false;
  let omitReasoningEffort = false;
  let activeResponseMaxTokens = maxTokens;
  let activeOpenAIEffort = isOpenAIReasoningEffortModel({
    provider: normalizedProvider,
    locality,
    model,
  })
    ? openaiReasoningEffort
    : null;

  const primaryWorstCase = assertBudgetForDispatch(maxTokens, "primary dispatch");
  try {
    response = await dispatchOnce({
      activeModel: model,
      activeMaxTokens: maxTokens,
      activeDisableThinking: disableThinking,
      activeOpenAIEffort,
    });
  } catch (primaryErr) {
    if (primaryErr?.aborted || signal?.aborted) {
      throw primaryErr;
    }
    if (isPaidRequest) {
      budgetTrackedCostUsd = Number((budgetTrackedCostUsd + primaryWorstCase).toFixed(6));
    }

    let activeErr = primaryErr;

    // Handle OpenAI models that reject reasoning_effort with HTTP 400 before response_format / fallbackModel
    if (
      activeErr?.status === 400 &&
      isOpenAICompatible &&
      activeOpenAIEffort !== null &&
      !omitReasoningEffort &&
      /reasoning_effort/i.test(activeErr.message || "")
    ) {
      omitReasoningEffort = true;
      const retryWorstCase = assertBudgetForDispatch(maxTokens, "reasoning_effort retry");
      try {
        response = await dispatchOnce({
          activeModel: model,
          activeMaxTokens: maxTokens,
          activeDisableThinking: disableThinking,
          activeOpenAIEffort,
          useLegacyMaxTokens,
          omitResponseFormat,
          omitReasoningEffort,
        });
      } catch (retryErr) {
        if (retryErr?.aborted || signal?.aborted) {
          throw retryErr;
        }
        if (isPaidRequest) {
          budgetTrackedCostUsd = Number((budgetTrackedCostUsd + retryWorstCase).toFixed(6));
        }
        activeErr = retryErr;
      }
    }

    // Handle OpenAI-compatible endpoints that reject response_format: json_object with HTTP 400
    if (
      !response &&
      activeErr?.status === 400 &&
      responseFormat === "json" &&
      isOpenAICompatible
    ) {
      omitResponseFormat = true;
      if (/max_completion_tokens/i.test(activeErr.message || "")) {
        useLegacyMaxTokens = true;
      }
      const retryWorstCase = assertBudgetForDispatch(maxTokens, "response_format retry");
      try {
        response = await dispatchOnce({
          activeModel: model,
          activeMaxTokens: maxTokens,
          activeDisableThinking: disableThinking,
          activeOpenAIEffort,
          useLegacyMaxTokens,
          omitResponseFormat,
          omitReasoningEffort,
        });
      } catch (retryErr) {
        if (retryErr?.aborted || signal?.aborted) {
          throw retryErr;
        }
        if (isPaidRequest) {
          budgetTrackedCostUsd = Number((budgetTrackedCostUsd + retryWorstCase).toFixed(6));
        }
        activeErr = retryErr;
      }
    } else if (
      // Handle OpenAI-compatible endpoints that reject max_completion_tokens with HTTP 400
      !response &&
      activeErr?.status === 400 &&
      /max_completion_tokens/i.test(activeErr.message || "") &&
      normalizedProvider === "openai"
    ) {
      useLegacyMaxTokens = true;
      const retryWorstCase = assertBudgetForDispatch(maxTokens, "max_tokens compatibility retry");
      try {
        response = await dispatchOnce({
          activeModel: model,
          activeMaxTokens: maxTokens,
          activeDisableThinking: disableThinking,
          activeOpenAIEffort,
          useLegacyMaxTokens,
          omitResponseFormat,
          omitReasoningEffort,
        });
      } catch (retryErr) {
        if (retryErr?.aborted || signal?.aborted) {
          throw retryErr;
        }
        if (isPaidRequest) {
          budgetTrackedCostUsd = Number((budgetTrackedCostUsd + retryWorstCase).toFixed(6));
        }
        activeErr = retryErr;
      }
    }

    if (!response) {
      if (
        (activeErr?.status === 400 || activeErr?.status === 404) &&
        fallbackModel &&
        fallbackModel !== model &&
        isFallbackCostAuthorized({ costTier, fallbackCostTier, locality })
      ) {
        fallbackUsed = true;
        const fallbackMaxTokens = resolveModelMaxTokens(fallbackModel);
        activeResponseMaxTokens = fallbackMaxTokens;
        assertBudgetForDispatch(fallbackMaxTokens, "fallbackModel retry");
        response = await dispatchOnce({
          activeModel: fallbackModel,
          activeMaxTokens: fallbackMaxTokens,
          activeDisableThinking: true,
          activeOpenAIEffort,
          useLegacyMaxTokens,
          omitResponseFormat,
          omitReasoningEffort,
        });
      } else {
        throw activeErr;
      }
    }
  }

  const activeCostTier = fallbackUsed && fallbackCostTier ? fallbackCostTier : costTier;
  const firstResponseCost = estimateRequestCostUsd({
    locality,
    costTier: activeCostTier,
    promptTokens: response.usage.promptTokens,
    completionTokens: response.usage.completionTokens,
    inputChars,
    maxTokens: activeResponseMaxTokens,
  });
  actualSpentCostUsd = Number((actualSpentCostUsd + firstResponseCost).toFixed(6));
  budgetTrackedCostUsd = Number((budgetTrackedCostUsd + firstResponseCost).toFixed(6));

  // G5: Reasoning-token exhaustion recovery - retry once with thinking disabled and larger token budget (never below first limit)
  if (response.reasoningExhausted && !signal?.aborted) {
    reasoningRetryUsed = true;
    const retryModel = fallbackUsed && fallbackModel ? fallbackModel : model;
    const retryBaseMaxTokens = resolveModelMaxTokens(retryModel);
    const retryBudget = hasPositiveTokenLimit(retryBaseMaxTokens)
      ? Math.max(retryBaseMaxTokens, Math.min(Math.max(retryBaseMaxTokens * 2, 4096), 8192))
      : undefined;
    const retryOpenAIEffort =
      isOpenAIReasoningEffortModel({
        provider: normalizedProvider,
        locality,
        model: retryModel,
      }) && !omitReasoningEffort
        ? nextOpenAIRetryEffort(activeOpenAIEffort)
        : null;
    assertBudgetForDispatch(retryBudget, "reasoning-token retry");
    activeResponseMaxTokens = retryBudget;
    response = await dispatchOnce({
      activeModel: retryModel,
      activeMaxTokens: retryBudget,
      activeDisableThinking: true,
      activeOpenAIEffort: retryOpenAIEffort,
      useLegacyMaxTokens,
      omitResponseFormat,
      omitReasoningEffort,
    });
    const retryResponseCost = estimateRequestCostUsd({
      locality,
      costTier: activeCostTier,
      promptTokens: response.usage.promptTokens,
      completionTokens: response.usage.completionTokens,
      inputChars,
      maxTokens: retryBudget,
    });
    actualSpentCostUsd = Number((actualSpentCostUsd + retryResponseCost).toFixed(6));
    budgetTrackedCostUsd = Number((budgetTrackedCostUsd + retryResponseCost).toFixed(6));
    if (response.reasoningExhausted && !response.text) {
      const budgetLabel = hasPositiveTokenLimit(retryBudget) ? `${retryBudget}` : "unlimited";
      const err = new Error(
        `Model (${response.model}) exhausted output/reasoning token budget (${budgetLabel}) without producing a final response.`
      );
      err.code = "REASONING_TOKEN_EXHAUSTION";
      err.spentCostUsd = Number(actualSpentCostUsd.toFixed(6));
      throw err;
    }
  }

  const sanitizedText = normalizeSanitizedText(sanitizeOutputImpl(response.text)).trim();
  const latencyMs = Date.now() - startedAt;
  const estimatedCostUsd = Number(actualSpentCostUsd.toFixed(6));

  return {
    ok: true,
    model: response.model || model,
    text: sanitizedText,
    usage: response.usage,
    finishReason: response.finishReason,
    estimatedCostUsd,
    fallbackUsed,
    reasoningRetryUsed,
    latencyMs,
  };
}
