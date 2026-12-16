import { buildProvenanceEnvelope } from "../contracts/tool_schemas.mjs";
import { detectCloudEnvKeys, probeLocalEndpoints } from "../discovery/endpoints.mjs";
import { checkHardwareHeadroom, probeHardware } from "../discovery/hardware.mjs";
import { executeAdapter } from "../providers/adapter_client.mjs";
import { defaultLocalManager } from "../providers/local_manager.mjs";
import { isOfflineMode } from "../safety/offline.mjs";
import { buildCandidateDescriptors } from "../router/capability_router.mjs";

const SERVER_VERSION = "2.1.4";

async function runOptionalUpdateCheck(config, deps, { env = process.env, offline = false } = {}) {
  if (offline || isOfflineMode({ config, env })) {
    return { skipped: true, reason: "Update check disabled in offline mode." };
  }
  const privacyMode = String(config?.privacy_mode ?? "local-only")
    .trim()
    .toLowerCase()
    .replace(/-/g, "_");
  if (privacyMode !== "hybrid" && privacyMode !== "cloud") {
    return { skipped: true, reason: "Disabled in local-only air-gap mode." };
  }
  if (typeof deps.checkForUpdates === "function") {
    return deps.checkForUpdates({ config, currentVersion: SERVER_VERSION, env, offline }).catch(() => null);
  }
  const mod = await import("../observability/update_check.mjs").catch(() => null);
  if (!mod) return null;
  const fn = mod.checkForUpdates || mod.checkUpdate || mod.default;
  if (typeof fn !== "function") return null;
  try {
    return await fn({ config, currentVersion: SERVER_VERSION, env, offline });
  } catch {
    return null;
  }
}

export async function runStatusTool(args = {}, runtime = {}) {
  const startedAt = Date.now();
  const {
    config = {},
    ledger = null,
    localManager = defaultLocalManager,
    env = process.env,
    signal = null,
    deps = {},
  } = runtime;

  const probeHwImpl = deps.probeHardware || probeHardware;
  const headroomImpl = deps.checkHardwareHeadroom || checkHardwareHeadroom;
  const probeEpImpl = deps.probeLocalEndpoints || probeLocalEndpoints;
  const detectKeysImpl = deps.detectCloudEnvKeys || detectCloudEnvKeys;
  const executeAdapterImpl = deps.executeAdapter || executeAdapter;

  const refresh = Boolean(args.refresh);
  // Offline air-gap: never execute adapter probes (HTTP or CLI), even when refresh is requested.
  const offline = Boolean(args.offline) || isOfflineMode({ config, env });
  const includeHints = args.include_hints !== false;

  const [hardware, localEndpoints, updateCheck] = await Promise.all([
    probeHwImpl({ refresh, signal }),
    probeEpImpl(config, { useNegativeCache: !refresh, parentSignal: signal, env }),
    runOptionalUpdateCheck(config, deps, { env, offline }),
  ]);

  const headroom = headroomImpl(hardware, config, {});
  const cloudKeysPresent = detectKeysImpl(env);
  const candidates = buildCandidateDescriptors({
    config,
    discoveredEndpoints: localEndpoints,
    cloudEnvKeys: cloudKeysPresent,
    env,
  });

  const configuredAdapters = Array.isArray(config.adapters) ? config.adapters : [];
  const adapterSummaries = [];
  for (const adapter of configuredAdapters) {
    const summary = {
      id: adapter.id,
      type: adapter.type,
      enabled: adapter.enabled !== false,
      capabilities: adapter.capabilities,
      probed: null,
    };
    if (refresh && summary.enabled && config.allow_adapters && offline) {
      summary.probed = {
        ok: false,
        skipped: true,
        reason: "Adapter probes are disabled while offline mode (--offline / FUSION_OFFLINE=1) is active.",
      };
    } else if (refresh && summary.enabled && config.allow_adapters) {
      try {
        const res = await executeAdapterImpl(
          {
            adapter,
            operation: "probe",
            payload: {},
            confidentialityTier: "internal",
            timeoutMs: Math.min(adapter.timeout_ms || 10000, 10000),
            config,
            env,
            signal,
          },
          deps
        );
        summary.probed = { ok: res.ok, status: res.status, result: res.result };
      } catch (err) {
        summary.probed = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    adapterSummaries.push(summary);
  }

  const sessionId = runtime.sessionId || null;
  const scorecard = ledger ? ledger.getScorecard() : null;
  const telemetry =
    ledger && typeof ledger.getSessionStats === "function"
      ? ledger.getSessionStats({ sessionId })
      : null;
  const telemetry7d =
    ledger && typeof ledger.getSessionStats === "function"
      ? ledger.getSessionStats({ days: 7 })
      : null;
  const telemetryAll =
    ledger && typeof ledger.getSessionStats === "function"
      ? ledger.getSessionStats({})
      : null;
  const tuningHints =
    includeHints && ledger ? ledger.getTuningHints({ config, hardware }) : undefined;

  const latencyMs = Date.now() - startedAt;
  const provenance = buildProvenanceEnvelope({
    backend_used: "fusion-bridge-local",
    model_used: "diagnostic-probe",
    locality: "local",
    tier: "fast",
    escalated: false,
    escalation_chain: [],
    redactions_applied: 0,
    secret_detected: false,
    estimated_cost_usd: 0,
    latency_ms: latencyMs,
  });

  return {
    ok: true,
    server_version: SERVER_VERSION,
    active_preset: config.active_preset || "local-only",
    privacy_mode: config.privacy_mode || "local-only",
    cloud_spend_opt_in: Boolean(config.cloud_spend_opt_in),
    max_cost_usd: Number(config.max_cost_usd ?? 0),
    allow_adapters: Boolean(config.allow_adapters),
    hardware,
    headroom,
    local_endpoints: localEndpoints,
    cloud_keys_present: cloudKeysPresent,
    capabilities: candidates.map((c) => ({
      candidate_id: c.candidate_id,
      backend_id: c.backend_id,
      model: c.model,
      modalities: c.modalities,
      locality: c.locality,
      cost_tier: c.cost_tier,
      tier: c.tier,
      context_window: c.context_window,
      reachable: c.reachable,
    })),
    adapters: adapterSummaries,
    managed_local_servers: localManager ? localManager.getManagedState() : {},
    session_id: sessionId,
    scorecard,
    ...(telemetry ? { telemetry } : {}),
    ...(telemetry7d ? { telemetry_7d: telemetry7d } : {}),
    ...(telemetryAll ? { telemetry_all: telemetryAll } : {}),
    ...(tuningHints !== undefined ? { tuning_hints: tuningHints } : {}),
    ...(updateCheck ? { update_check: updateCheck } : {}),
    provenance,
  };
}
