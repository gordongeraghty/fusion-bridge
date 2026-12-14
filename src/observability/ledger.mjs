import fs from "node:fs";
import path from "node:path";
import { getConfigDir } from "../contracts/config_schema.mjs";

export const CIRCUIT_BREAKER_THRESHOLD = 3;
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 60_000;
const FRONTIER_BASELINE_COST_PER_CALL_USD = 0.03;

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

  function updateCircuit(backendId, { ok, aborted, errorCode, now }) {
    if (!backendId || backendId === "unknown") return;
    // G9: Never punish a backend or trip circuit breakers on caller-cancelled/aborted calls
    if (aborted) return;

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

  function recordEvent(event = {}) {
    const now = typeof event.timestampMs === "number" ? event.timestampMs : Date.now();
    const locality = event.locality || "local";
    const ok = Boolean(event.ok);
    const aborted = Boolean(event.aborted);
    const estimatedCostUsd = Number(event.estimated_cost_usd ?? event.estimatedCostUsd ?? 0);
    const defaultSavings =
      ok && (locality === "local" || estimatedCostUsd < FRONTIER_BASELINE_COST_PER_CALL_USD)
        ? Math.max(0, Number((FRONTIER_BASELINE_COST_PER_CALL_USD - estimatedCostUsd).toFixed(6)))
        : 0;
    const estimatedSavingsUsd =
      event.estimated_savings_usd !== undefined
        ? Number(event.estimated_savings_usd)
        : event.estimatedSavingsUsd !== undefined
          ? Number(event.estimatedSavingsUsd)
          : defaultSavings;

    const record = {
      ts: new Date(now).toISOString(),
      tool: event.tool || "unknown",
      backend_id: event.backend_id || event.backendId || "unknown",
      model: event.model || "unknown",
      locality,
      tier: event.tier || "fast",
      ok,
      aborted,
      error_code: event.error_code || event.errorCode || null,
      latency_ms: Number(event.latency_ms ?? event.latencyMs ?? 0),
      escalated: Boolean(event.escalated),
      escalation_hops: Number(event.escalation_hops ?? event.escalationHops ?? 0),
      redactions_applied: Number(event.redactions_applied ?? event.redactionsApplied ?? 0),
      secret_detected: Boolean(event.secret_detected ?? event.secretDetected),
      secret_blocked: Boolean(event.secret_blocked ?? event.secretBlocked),
      estimated_cost_usd: estimatedCostUsd,
      estimated_savings_usd: estimatedSavingsUsd,
    };

    updateCircuit(record.backend_id, {
      ok: record.ok,
      aborted: record.aborted,
      errorCode: record.error_code,
      now,
    });

    try {
      fsImpl.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      fsImpl.appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`, "utf8");
    } catch {
      // Observability persistence must never crash request handling
    }

    return record;
  }

  function isCircuitOpen(backendId, now = Date.now()) {
    const state = circuits.get(backendId);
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

  function getCircuitStates(now = Date.now()) {
    const result = {};
    for (const backendId of circuits.keys()) {
      result[backendId] = isCircuitOpen(backendId, now);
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

  function getScorecard({ now = Date.now(), limit = 5000 } = {}) {
    const entries = readEntries({ limit });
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

  return {
    ledgerPath,
    recordEvent,
    isCircuitOpen,
    getCircuitStates,
    readEntries,
    getScorecard,
    getTuningHints,
  };
}
