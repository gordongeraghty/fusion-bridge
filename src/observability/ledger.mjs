import fs from "node:fs";
import path from "node:path";
import { getConfigDir } from "../contracts/config_schema.mjs";
import { redactSensitiveContent } from "../safety/redact.mjs";

export const CIRCUIT_BREAKER_THRESHOLD = 3;
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 60_000;
export const MIN_RATE_LIMIT_COOLDOWN_MS = 15_000;
export const MAX_RATE_LIMIT_COOLDOWN_MS = 300_000;
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const FRONTIER_BASELINE_COST_PER_CALL_USD = 0.03;
const FRONTIER_INPUT_USD_PER_M = 3.0;
const FRONTIER_OUTPUT_USD_PER_M = 15.0;

function estimateFrontierBaselineUsd(
  promptTokens,
  completionTokens,
  inputPerM = FRONTIER_INPUT_USD_PER_M,
  outputPerM = FRONTIER_OUTPUT_USD_PER_M
) {
  if (promptTokens > 0 || completionTokens > 0) {
    const cost =
      (promptTokens / 1_000_000) * inputPerM +
      (completionTokens / 1_000_000) * outputPerM;
    return Number(cost.toFixed(6));
  }
  return FRONTIER_BASELINE_COST_PER_CALL_USD;
}

// A caller can put a key into "backend_id" or "model" by mistake.
function cleanName(value) {
  return value ? redactSensitiveContent(String(value)).text : "unknown";
}

function sanitizeTaskLabel(rawLabel) {
  if (typeof rawLabel !== "string") return null;
  const cleaned = rawLabel.replace(/[\r\n\t]+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > 120 ? `${cleaned.slice(0, 117)}...` : cleaned;
}

function clampRateLimitCooldownMs(retryAfterMs) {
  if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) {
    return DEFAULT_RATE_LIMIT_COOLDOWN_MS;
  }
  return Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, Math.max(MIN_RATE_LIMIT_COOLDOWN_MS, Math.round(retryAfterMs)));
}

/**
 * Append-only local JSONL Savings & Health Ledger.
 * Tracks backend usage, latency, escalations, secrets blocked, estimated savings,
 * short-term circuit breakers (3 consecutive failures), and read-only tuning hints.
 * Never mutates config.json and never transmits remote telemetry.
 */
export function createLedger(options = {}) {
  const env = options.env || process.env;
  const configDir = options.configDir || getConfigDir(env);
  const ledgerPath = options.ledgerPath || path.join(configDir, "ledger.jsonl");
  const failureThreshold = Number(options.failureThreshold) || CIRCUIT_BREAKER_THRESHOLD;
  const cooldownMs = Number(options.cooldownMs) || DEFAULT_CIRCUIT_COOLDOWN_MS;
  const fsImpl = options.fs || fs;

  // In-memory short-term circuit-breaker map: backendId -> { consecutiveFailures, openUntil, openedAt, lastError }
  const circuits = new Map();
  // In-memory 1-hit rate-limit cooldown map: `${backendId}::${model}` -> { openUntil, openedAt, retryAfterMs, lastError }
  const rateLimitCooldowns = new Map();
  // Rolling in-memory reliability stats: `${tool}::${backendId}::${model}` -> { total, issues, refused, parseFallback, failed }
  const reliabilityStats = new Map();

  function updateCircuit(backendId, model, { ok, aborted, errorCode, httpStatus, retryAfterMs, now }) {
    if (!backendId || backendId === "unknown") return;
    // G9: Never punish a backend or trip circuit breakers on caller-cancelled/aborted calls
    if (aborted) return;

    const isRateLimit = httpStatus === 429 || errorCode === "HTTP_429";
    const hasSpecificModel = Boolean(model && model !== "unknown");
    const modelKey = hasSpecificModel ? `${backendId}::${model}` : null;

    if (ok) {
      if (modelKey) {
        rateLimitCooldowns.delete(modelKey);
      }
    } else if (isRateLimit && modelKey) {
      const clampedMs = clampRateLimitCooldownMs(retryAfterMs);
      rateLimitCooldowns.set(modelKey, {
        openUntil: now + clampedMs,
        openedAt: now,
        retryAfterMs: clampedMs,
        lastError: errorCode || "HTTP_429",
      });
      // Cool down the specific (backendId, model) without poisoning sibling models on backendId
      return;
    }

    const current = circuits.get(backendId) || {
      consecutiveFailures: 0,
      openUntil: 0,
      openedAt: null,
      lastError: null,
    };

    if (ok) {
      current.consecutiveFailures = 0;
      current.openUntil = 0;
      current.openedAt = null;
      current.lastError = null;
    } else {
      current.consecutiveFailures += 1;
      current.lastError = errorCode || "ERROR";
      if (current.consecutiveFailures >= failureThreshold) {
        current.openedAt = now;
        current.openUntil = now + cooldownMs;
      }
    }

    circuits.set(backendId, current);
  }

  function updateReliability(record) {
    if (record.aborted || !record.backend_id || record.backend_id === "unknown") return;
    const key = `${record.tool}::${record.backend_id}::${record.model || "unknown"}`;
    const cur = reliabilityStats.get(key) || {
      total: 0,
      issues: 0,
      refused: 0,
      parseFallback: 0,
      failed: 0,
    };
    cur.total += 1;
    if (!record.ok) {
      cur.failed += 1;
      cur.issues += 1;
    } else if (record.refused || record.parse_fallback) {
      if (record.refused) cur.refused += 1;
      if (record.parse_fallback) cur.parseFallback += 1;
      cur.issues += 1;
    }
    reliabilityStats.set(key, cur);
  }

  function recordEvent(event = {}) {
    const now = typeof event.timestampMs === "number" ? event.timestampMs : Date.now();
    const locality = event.locality || "local";
    const ok = Boolean(event.ok);
    const aborted = Boolean(event.aborted);
    const promptTokens = Math.max(0, Number(event.prompt_tokens ?? event.promptTokens ?? 0) || 0);
    const completionTokens = Math.max(0, Number(event.completion_tokens ?? event.completionTokens ?? 0) || 0);
    const httpStatus =
      typeof event.http_status === "number" && Number.isFinite(event.http_status)
        ? event.http_status
        : typeof event.httpStatus === "number" && Number.isFinite(event.httpStatus)
          ? event.httpStatus
          : null;
    const retryAfterMs =
      typeof event.retry_after_ms === "number" && Number.isFinite(event.retry_after_ms)
        ? event.retry_after_ms
        : typeof event.retryAfterMs === "number" && Number.isFinite(event.retryAfterMs)
          ? event.retryAfterMs
          : null;
    const estimatedCostUsd = Number(event.estimated_cost_usd ?? event.estimatedCostUsd ?? 0);
    const offloadedFileBytes = Math.max(
      0,
      Math.round(Number(event.offloaded_file_bytes ?? event.offloadedFileBytes ?? 0) || 0)
    );
    const fileTokenFloor = ok && offloadedFileBytes > 0 ? Math.ceil(offloadedFileBytes / 4) : 0;
    const effectivePromptTokens = Math.max(promptTokens, fileTokenFloor);
    const baselineUsd = estimateFrontierBaselineUsd(effectivePromptTokens, completionTokens);
    const defaultSavings =
      ok && (locality === "local" || estimatedCostUsd < baselineUsd)
        ? Math.max(0, Number((baselineUsd - estimatedCostUsd).toFixed(6)))
        : 0;
    const estimatedSavingsUsd =
      event.estimated_savings_usd !== undefined
        ? Number(event.estimated_savings_usd)
        : event.estimatedSavingsUsd !== undefined
          ? Number(event.estimatedSavingsUsd)
          : defaultSavings;
    const taskLabel = sanitizeTaskLabel(event.task_label ?? event.taskLabel ?? null);
    const sessionId =
      typeof (event.session_id ?? event.sessionId) === "string" &&
      (event.session_id ?? event.sessionId).trim().length > 0
        ? (event.session_id ?? event.sessionId).trim()
        : null;
    const routingReason =
      typeof (event.routing_reason ?? event.routingReason) === "string" &&
      (event.routing_reason ?? event.routingReason).trim().length > 0
        ? (event.routing_reason ?? event.routingReason).trim()
        : null;

    const record = {
      ts: new Date(now).toISOString(),
      ...(sessionId ? { session_id: sessionId } : {}),
      tool: event.tool || "unknown",
      backend_id: cleanName(event.backend_id || event.backendId),
      model: cleanName(event.model),
      locality,
      tier: event.tier || "fast",
      ok,
      aborted,
      error_code: event.error_code || event.errorCode || null,
      http_status: httpStatus,
      retry_after_ms: retryAfterMs,
      refused: Boolean(event.refused),
      parse_fallback: Boolean(event.parse_fallback ?? event.parseFallback),
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      offloaded_file_bytes: offloadedFileBytes,
      ...(routingReason ? { routing_reason: routingReason } : {}),
      ...(taskLabel ? { task_label: taskLabel } : {}),
      latency_ms: Number(event.latency_ms ?? event.latencyMs ?? 0),
      escalated: Boolean(event.escalated),
      escalation_hops: Number(event.escalation_hops ?? event.escalationHops ?? 0),
      redactions_applied: Number(event.redactions_applied ?? event.redactionsApplied ?? 0),
      secret_detected: Boolean(event.secret_detected ?? event.secretDetected),
      secret_blocked: Boolean(event.secret_blocked ?? event.secretBlocked),
      estimated_cost_usd: estimatedCostUsd,
      estimated_savings_usd: estimatedSavingsUsd,
    };

    updateCircuit(record.backend_id, record.model, {
      ok: record.ok,
      aborted: record.aborted,
      errorCode: record.error_code,
      httpStatus: record.http_status,
      retryAfterMs: record.retry_after_ms,
      now,
    });
    updateReliability(record);

    try {
      fsImpl.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      fsImpl.appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`, "utf8");
    } catch {
      // Observability persistence must never crash request handling
    }

    return record;
  }

  function isModelCooledDown(backendId, model, now = Date.now()) {
    if (!backendId || !model || model === "unknown") {
      return { open: false, cooldownRemainingMs: 0, openedAt: null, lastError: null };
    }
    const state = rateLimitCooldowns.get(`${backendId}::${model}`);
    if (!state) {
      return { open: false, cooldownRemainingMs: 0, openedAt: null, lastError: null };
    }
    const open = state.openUntil > now;
    return {
      open,
      cooldownRemainingMs: open ? state.openUntil - now : 0,
      openedAt: state.openedAt ? new Date(state.openedAt).toISOString() : null,
      lastError: state.lastError,
    };
  }

  function isCircuitOpen(backendId, now = Date.now(), options = {}) {
    const state = circuits.get(backendId);
    const modelState = options?.model ? isModelCooledDown(backendId, options.model, now) : null;
    if (modelState?.open) {
      return {
        open: true,
        consecutiveFailures: state?.consecutiveFailures ?? 0,
        cooldownRemainingMs: modelState.cooldownRemainingMs,
        openedAt: modelState.openedAt,
        lastError: modelState.lastError,
        rateLimited: true,
      };
    }
    if (!state) {
      return { open: false, consecutiveFailures: 0, cooldownRemainingMs: 0, openedAt: null };
    }
    const open = state.openUntil > now;
    return {
      open,
      consecutiveFailures: state.consecutiveFailures,
      cooldownRemainingMs: open ? state.openUntil - now : 0,
      openedAt: state.openedAt ? new Date(state.openedAt).toISOString() : null,
      lastError: state.lastError,
    };
  }

  function getModelReliability(tool, backendId, model) {
    const key = `${tool || "unknown"}::${backendId || "unknown"}::${model || "unknown"}`;
    const cur = reliabilityStats.get(key);
    if (!cur || cur.total === 0) {
      return { total: 0, issues: 0, issueRate: 0, refused: 0, parseFallback: 0, failed: 0 };
    }
    return {
      ...cur,
      issueRate: Number((cur.issues / cur.total).toFixed(4)),
    };
  }

  function getCircuitStates(now = Date.now()) {
    const result = {};
    for (const backendId of circuits.keys()) {
      result[backendId] = isCircuitOpen(backendId, now);
    }
    return result;
  }

  function getRateLimitCooldowns(now = Date.now()) {
    const result = {};
    for (const [key, state] of rateLimitCooldowns.entries()) {
      if (state.openUntil > now) {
        result[key] = {
          open: true,
          cooldownRemainingMs: state.openUntil - now,
          openedAt: state.openedAt ? new Date(state.openedAt).toISOString() : null,
          lastError: state.lastError,
        };
      }
    }
    return result;
  }

  function readEntries({ limit = 5000 } = {}) {
    if (!fsImpl.existsSync(ledgerPath)) {
      return [];
    }
    let raw = "";
    try {
      raw = fsImpl.readFileSync(ledgerPath, "utf8");
    } catch {
      return [];
    }
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const slice = limit > 0 && lines.length > limit ? lines.slice(lines.length - limit) : lines;
    const entries = [];
    for (const line of slice) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object") {
          entries.push(parsed);
        }
      } catch {
        // Ignore malformed JSONL line safely
      }
    }
    return entries;
  }

  function recordProofReceipt(receipt) {
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
      return null;
    }
    const entry = {
      kind: "vericoding_proof_receipt",
      ts: receipt.timestamp_utc || new Date().toISOString(),
      receipt,
    };
    try {
      fsImpl.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      fsImpl.appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      // Observability persistence must never crash request handling
    }
    return entry;
  }

  function readProofReceipts({ limit = 500 } = {}) {
    const matches = readEntries({ limit: 0 })
      .filter((entry) => entry && entry.kind === "vericoding_proof_receipt" && entry.receipt)
      .map((entry) => entry.receipt);
    return limit > 0 && matches.length > limit ? matches.slice(matches.length - limit) : matches;
  }

  function readCallEntries({ limit = 5000 } = {}) {
    const calls = readEntries({ limit: 0 }).filter(
      (entry) => entry?.kind !== "vericoding_proof_receipt"
    );
    return limit > 0 && calls.length > limit ? calls.slice(calls.length - limit) : calls;
  }

  function getScorecard({ now = Date.now(), limit = 5000 } = {}) {
    const entries = readCallEntries({ limit });
    let totalCalls = 0;
    let succeededCalls = 0;
    let localCalls = 0;
    let cloudCalls = 0;
    let adapterCalls = 0;
    let totalLatencyMs = 0;
    let escalationsTotal = 0;
    let secretsDetectedTotal = 0;
    let secretsBlockedTotal = 0;
    let redactionsAppliedTotal = 0;
    let totalCostUsd = 0;
    let totalSavingsUsd = 0;

    for (const entry of entries) {
      totalCalls += 1;
      if (entry.ok) succeededCalls += 1;
      if (entry.locality === "local") localCalls += 1;
      else if (entry.locality === "cloud") cloudCalls += 1;
      else if (entry.locality === "adapter") adapterCalls += 1;
      totalLatencyMs += Number(entry.latency_ms) || 0;
      if (entry.escalated) escalationsTotal += 1;
      if (entry.secret_detected) secretsDetectedTotal += 1;
      if (entry.secret_blocked) secretsBlockedTotal += 1;
      redactionsAppliedTotal += Number(entry.redactions_applied) || 0;
      totalCostUsd += Number(entry.estimated_cost_usd) || 0;
      totalSavingsUsd += Number(entry.estimated_savings_usd) || 0;
    }

    const activeBreakers = {};
    for (const [id, st] of Object.entries(getCircuitStates(now))) {
      if (st.open || st.consecutiveFailures > 0) {
        activeBreakers[id] = st;
      }
    }
    const activeCooldowns = getRateLimitCooldowns(now);

    return {
      ledger_path: ledgerPath,
      total_calls: totalCalls,
      succeeded_calls: succeededCalls,
      success_rate_pct: totalCalls > 0 ? Number(((succeededCalls / totalCalls) * 100).toFixed(1)) : 100,
      local_calls: localCalls,
      cloud_calls: cloudCalls,
      adapter_calls: adapterCalls,
      local_share_pct: totalCalls > 0 ? Number(((localCalls / totalCalls) * 100).toFixed(1)) : 0,
      avg_latency_ms: totalCalls > 0 ? Math.round(totalLatencyMs / totalCalls) : 0,
      escalations_total: escalationsTotal,
      secrets_detected_total: secretsDetectedTotal,
      secrets_blocked_total: secretsBlockedTotal,
      redactions_applied_total: redactionsAppliedTotal,
      total_estimated_cost_usd: Number(totalCostUsd.toFixed(6)),
      total_estimated_savings_usd: Number(totalSavingsUsd.toFixed(6)),
      circuit_breakers: activeBreakers,
      ...(Object.keys(activeCooldowns).length > 0 ? { rate_limit_cooldowns: activeCooldowns } : {}),
    };
  }

  /**
   * Produces read-only advisory tuning hints from ledger telemetry and hardware state.
   * Never mutates user config.
   */
  function getTuningHints({ config = {}, hardware = null, now = Date.now() } = {}) {
    const scorecard = getScorecard({ now });
    const hints = [];

    for (const [backendId, state] of Object.entries(scorecard.circuit_breakers)) {
      if (state.open) {
        hints.push(
          `Backend "${backendId}" circuit breaker is open (${state.consecutiveFailures} consecutive failures, ${Math.ceil(state.cooldownRemainingMs / 1000)}s cooldown remaining). Check endpoint health.`
        );
      }
    }

    if (scorecard.total_calls >= 5 && scorecard.escalations_total / scorecard.total_calls >= 0.4) {
      hints.push(
        `High escalation rate (${scorecard.escalations_total}/${scorecard.total_calls} calls). Consider defaulting complex subtasks to tier="deep" to avoid wasted fast-tier hops.`
      );
    }

    if (scorecard.secrets_blocked_total > 0) {
      hints.push(
        `Layer-1 airlock blocked ${scorecard.secrets_blocked_total} external call(s) containing secrets. Keep confidential workloads on "local_only" or strip credentials before dispatch.`
      );
    }

    const freeVramMib = hardware?.free_vram_mib ?? hardware?.freeVramMib;
    if (
      scorecard.cloud_calls > 0 &&
      scorecard.local_calls === 0 &&
      typeof freeVramMib === "number" &&
      freeVramMib >= (config.min_free_vram_mib ?? 4096)
    ) {
      hints.push(
        `Local GPU has ${freeVramMib} MiB free VRAM while all recent calls used cloud. Enabling a local llama-server or Ollama backend can reduce API spend.`
      );
    }

    if (scorecard.total_calls === 0) {
      hints.push("No recorded calls in the local ledger yet. Run fusion_delegate or fusion_critique to populate savings metrics.");
    }

    return hints;
  }

  function getLatestSessionId({ limit = 5000 } = {}) {
    const entries = readCallEntries({ limit });
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const sid = entries[i]?.session_id;
      if (typeof sid === "string" && sid.length > 0) {
        return sid;
      }
    }
    return null;
  }

  /**
   * Computes session-scoped or windowed cost, context-avoidance, and per-model telemetry.
   */
  function getSessionStats({
    sessionId = null,
    days = null,
    limit = 5000,
    now = Date.now(),
    frontierInputPerM = FRONTIER_INPUT_USD_PER_M,
    frontierOutputPerM = FRONTIER_OUTPUT_USD_PER_M,
    maxModels = null,
    maxRecentTasks = 25,
    compactTasks = false,
  } = {}) {
    const allEntries = readCallEntries({ limit });

    const maxAgeMs =
      typeof days === "number" && Number.isFinite(days) && days > 0 ? days * 86_400_000 : null;
    const filtered = allEntries.filter((entry) => {
      if (sessionId && entry.session_id !== sessionId) return false;
      if (maxAgeMs !== null) {
        const tsMs = Date.parse(entry.ts || "");
        if (!Number.isFinite(tsMs) || now - tsMs > maxAgeMs) return false;
      }
      return true;
    });
    return {
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(days !== null && days !== undefined ? { days } : {}),
      ...summarizeEntries(filtered, { frontierInputPerM, frontierOutputPerM, maxModels, maxRecentTasks, compactTasks }),
    };
  }

  function summarizeEntries(
    filtered,
    {
      frontierInputPerM = FRONTIER_INPUT_USD_PER_M,
      frontierOutputPerM = FRONTIER_OUTPUT_USD_PER_M,
      maxModels = null,
      maxRecentTasks = 25,
      compactTasks = false,
    } = {}
  ) {
    let totalCalls = 0;
    let succeededCalls = 0;
    let localCalls = 0;
    let cloudCalls = 0;
    let adapterCalls = 0;
    let totalLatencyMs = 0;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalOffloadedFileBytes = 0;
    let contextTokensAvoided = 0;
    let totalCostUsd = 0;
    let totalBaselineUsd = 0;
    let totalSavingsUsd = 0;
    let secretsDetectedTotal = 0;
    let secretsBlockedTotal = 0;
    let redactionsAppliedTotal = 0;
    let escalationsTotal = 0;
    let rateLimitHitsTotal = 0;

    const modelMap = new Map();

    for (const entry of filtered) {
      totalCalls += 1;
      const ok = Boolean(entry.ok);
      if (ok) succeededCalls += 1;
      const locality = entry.locality || "local";
      if (locality === "local") localCalls += 1;
      else if (locality === "cloud") cloudCalls += 1;
      else if (locality === "adapter") adapterCalls += 1;

      const latency = Number(entry.latency_ms) || 0;
      totalLatencyMs += latency;
      const pTok = Math.max(0, Number(entry.prompt_tokens) || 0);
      const cTok = Math.max(0, Number(entry.completion_tokens) || 0);
      const fileBytes = Math.max(0, Number(entry.offloaded_file_bytes) || 0);
      totalPromptTokens += pTok;
      totalCompletionTokens += cTok;
      totalOffloadedFileBytes += fileBytes;

      const fileTokens = Math.ceil(fileBytes / 4);
      const avoidedForCall =
        locality === "local" ? pTok + cTok + fileTokens : fileTokens;
      if (ok) {
        contextTokensAvoided += avoidedForCall;
      }

      const effectivePromptTokens = ok && fileBytes > 0 ? Math.max(pTok, fileTokens) : pTok;
      const cost = Number(entry.estimated_cost_usd) || 0;
      totalCostUsd += cost;
      let baseline = 0;
      let savings = 0;
      if (ok) {
        baseline = estimateFrontierBaselineUsd(effectivePromptTokens, cTok, frontierInputPerM, frontierOutputPerM);
        savings =
          locality === "local" || cost < baseline
            ? Math.max(0, Number((baseline - cost).toFixed(6)))
            : 0;
      }
      totalBaselineUsd += baseline;
      totalSavingsUsd += savings;

      if (entry.secret_detected) secretsDetectedTotal += 1;
      if (entry.secret_blocked) secretsBlockedTotal += 1;
      redactionsAppliedTotal += Number(entry.redactions_applied) || 0;
      if (entry.escalated) escalationsTotal += 1;
      if (entry.http_status === 429 || entry.error_code === "HTTP_429") rateLimitHitsTotal += 1;

      const backendId = entry.backend_id || "unknown";
      const modelName = entry.model || "unknown";
      const isPlaceholderRow =
        (backendId === "none" && modelName === "none") ||
        (!ok &&
          (backendId === "none" || backendId === "unknown") &&
          (modelName === "none" || modelName === "unknown"));

      if (!isPlaceholderRow) {
        const mKey = `${backendId}::${modelName}::${entry.tier || "fast"}::${locality}`;
        const mStat = modelMap.get(mKey) || {
          backend_id: backendId,
          model: modelName,
          tier: entry.tier || "fast",
          locality,
          calls: 0,
          succeeded_calls: 0,
          prompt_tokens: 0,
          completion_tokens: 0,
          offloaded_file_bytes: 0,
          total_latency_ms: 0,
          secret_calls: 0,
          secret_blocked_calls: 0,
          redactions_applied: 0,
          estimated_cost_usd: 0,
          estimated_savings_usd: 0,
        };
        mStat.calls += 1;
        if (ok) mStat.succeeded_calls += 1;
        mStat.prompt_tokens += effectivePromptTokens;
        mStat.completion_tokens += cTok;
        mStat.offloaded_file_bytes += fileBytes;
        mStat.total_latency_ms += latency;
        if (entry.secret_detected) mStat.secret_calls += 1;
        if (entry.secret_blocked) mStat.secret_blocked_calls += 1;
        mStat.redactions_applied += Number(entry.redactions_applied) || 0;
        mStat.estimated_cost_usd = Number((mStat.estimated_cost_usd + cost).toFixed(6));
        mStat.estimated_savings_usd = Number((mStat.estimated_savings_usd + savings).toFixed(6));
        modelMap.set(mKey, mStat);
      }
    }

    const sortedModels = [...modelMap.values()]
      .map((m) => ({
        backend_id: m.backend_id,
        model: m.model,
        tier: m.tier,
        locality: m.locality,
        calls: m.calls,
        succeeded_calls: m.succeeded_calls,
        prompt_tokens: m.prompt_tokens,
        completion_tokens: m.completion_tokens,
        offloaded_file_bytes: m.offloaded_file_bytes,
        avg_latency_ms: m.calls > 0 ? Math.round(m.total_latency_ms / m.calls) : 0,
        secret_calls: m.secret_calls,
        secret_blocked_calls: m.secret_blocked_calls,
        redactions_applied: m.redactions_applied,
        estimated_cost_usd: m.estimated_cost_usd,
        estimated_savings_usd: m.estimated_savings_usd,
      }))
      .sort((a, b) => b.calls - a.calls || b.estimated_savings_usd - a.estimated_savings_usd);

    const byModel =
      typeof maxModels === "number" && Number.isInteger(maxModels) && maxModels >= 0
        ? sortedModels.slice(0, maxModels)
        : sortedModels;

    const totalWorkTokens = totalPromptTokens + totalCompletionTokens + Math.ceil(totalOffloadedFileBytes / 4);
    const contextAvoidedPct =
      totalWorkTokens > 0
        ? Number(Math.min(100, (contextTokensAvoided / totalWorkTokens) * 100).toFixed(1))
        : 0;

    const recentLimit =
      typeof maxRecentTasks === "number" && Number.isInteger(maxRecentTasks) && maxRecentTasks >= 0
        ? maxRecentTasks
        : 25;
    const recentSlice = recentLimit > 0 ? filtered.slice(-recentLimit).reverse() : [];
    const recentTasks = recentSlice.map((e) => {
      if (compactTasks) {
        const offloadedBytes = Number(e.offloaded_file_bytes) || 0;
        const redactions = Number(e.redactions_applied) || 0;
        const cost = Number(e.estimated_cost_usd) || 0;
        return {
          tool: e.tool || "unknown",
          backend_id: e.backend_id || "unknown",
          model: e.model || "unknown",
          locality: e.locality || "local",
          tier: e.tier || "fast",
          ok: Boolean(e.ok),
          ...(e.error_code ? { error_code: e.error_code } : {}),
          latency_ms: Number(e.latency_ms) || 0,
          prompt_tokens: Number(e.prompt_tokens) || 0,
          completion_tokens: Number(e.completion_tokens) || 0,
          ...(offloadedBytes > 0 ? { offloaded_file_bytes: offloadedBytes } : {}),
          ...(e.routing_reason ? { routing_reason: e.routing_reason } : {}),
          ...(e.task_label ? { task_label: e.task_label } : {}),
          ...(e.escalated ? { escalated: true } : {}),
          ...(redactions > 0 ? { redactions_applied: redactions } : {}),
          ...(e.secret_detected ? { secret_detected: true } : {}),
          ...(e.secret_blocked ? { secret_blocked: true } : {}),
          ...(cost > 0 ? { estimated_cost_usd: cost } : {}),
          estimated_savings_usd: Number(e.estimated_savings_usd) || 0,
        };
      }
      return {
        ts: e.ts || null,
        session_id: e.session_id || null,
        tool: e.tool || "unknown",
        backend_id: e.backend_id || "unknown",
        model: e.model || "unknown",
        locality: e.locality || "local",
        tier: e.tier || "fast",
        ok: Boolean(e.ok),
        aborted: Boolean(e.aborted),
        error_code: e.error_code || null,
        latency_ms: Number(e.latency_ms) || 0,
        prompt_tokens: Number(e.prompt_tokens) || 0,
        completion_tokens: Number(e.completion_tokens) || 0,
        offloaded_file_bytes: Number(e.offloaded_file_bytes) || 0,
        routing_reason: e.routing_reason || null,
        task_label: e.task_label || null,
        escalated: Boolean(e.escalated),
        redactions_applied: Number(e.redactions_applied) || 0,
        secret_detected: Boolean(e.secret_detected),
        secret_blocked: Boolean(e.secret_blocked),
        estimated_cost_usd: Number(e.estimated_cost_usd) || 0,
        estimated_savings_usd: Number(e.estimated_savings_usd) || 0,
      };
    });

    return {
      frontier_rates: {
        input_per_m: frontierInputPerM,
        output_per_m: frontierOutputPerM,
      },
      total_calls: totalCalls,
      succeeded_calls: succeededCalls,
      success_rate_pct: totalCalls > 0 ? Number(((succeededCalls / totalCalls) * 100).toFixed(1)) : 100,
      local_calls: localCalls,
      cloud_calls: cloudCalls,
      adapter_calls: adapterCalls,
      local_share_pct: totalCalls > 0 ? Number(((localCalls / totalCalls) * 100).toFixed(1)) : 0,
      avg_latency_ms: totalCalls > 0 ? Math.round(totalLatencyMs / totalCalls) : 0,
      total_prompt_tokens: totalPromptTokens,
      total_completion_tokens: totalCompletionTokens,
      total_offloaded_file_bytes: totalOffloadedFileBytes,
      context_tokens_avoided: contextTokensAvoided,
      context_avoided_pct: contextAvoidedPct,
      total_estimated_cost_usd: Number(totalCostUsd.toFixed(6)),
      total_frontier_baseline_usd: Number(totalBaselineUsd.toFixed(6)),
      total_estimated_savings_usd: Number(totalSavingsUsd.toFixed(6)),
      secrets_detected_total: secretsDetectedTotal,
      secrets_blocked_total: secretsBlockedTotal,
      redactions_applied_total: redactionsAppliedTotal,
      escalations_total: escalationsTotal,
      rate_limit_hits_total: rateLimitHitsTotal,
      by_model: byModel,
      recent_tasks: recentTasks,
    };
  }

  /** One row per local calendar day, oldest first, including days with no calls. */
  function getDailyStats({ days = 14, now = Date.now() } = {}) {
    const today = new Date(now);
    // Built from the date each time, so a clock change on one day cannot shift the others.
    const midnight = (daysAgo) =>
      new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysAgo).getTime();
    const rows = [];
    for (let i = days - 1; i >= 0; i -= 1) {
      rows.push({ start: midnight(i), end: midnight(i - 1), entries: [] });
    }
    for (const entry of readCallEntries()) {
      const ts = Date.parse(entry.ts || "");
      rows.find((r) => ts >= r.start && ts < r.end)?.entries.push(entry);
    }
    return rows.map((r) => {
      const s = summarizeEntries(r.entries, { maxModels: 0, maxRecentTasks: 0 });
      const d = new Date(r.start);
      return {
        date: [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("-"),
        calls: s.total_calls,
        context_tokens_avoided: s.context_tokens_avoided,
        estimated_savings_usd: s.total_estimated_savings_usd,
      };
    });
  }

  return {
    ledgerPath,
    getDailyStats,
    recordEvent,
    recordProofReceipt,
    readProofReceipts,
    isCircuitOpen,
    isModelCooledDown,
    getModelReliability,
    getCircuitStates,
    getRateLimitCooldowns,
    readEntries,
    getLatestSessionId,
    getScorecard,
    getSessionStats,
    getTuningHints,
  };
}
