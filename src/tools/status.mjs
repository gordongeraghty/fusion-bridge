import { buildProvenanceEnvelope } from "../contracts/tool_schemas.mjs";
import { readPackageVersion } from "../contracts/version.mjs";
import { detectCloudEnvKeys, probeLocalEndpoints } from "../discovery/endpoints.mjs";
import { checkHardwareHeadroom, probeHardware } from "../discovery/hardware.mjs";
import { executeAdapter } from "../providers/adapter_client.mjs";
import { resolveProjectName } from "../safety/project_scope.mjs";
import { isOpenRouterEndpoint } from "../providers/llm_client.mjs";
import { defaultLocalManager } from "../providers/local_manager.mjs";
import { isOfflineMode } from "../safety/offline.mjs";
import { buildCandidateDescriptors } from "../router/capability_router.mjs";

const SERVER_VERSION = readPackageVersion();
// Compact mode promises <= 4,096 bytes. The target leaves 200 spare.
const COMPACT_MAX_BYTES = 4096;
const COMPACT_TARGET_BYTES = COMPACT_MAX_BYTES - 200;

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
  const verbose = Boolean(args.verbose);
  // Offline air-gap: never execute adapter probes (HTTP or CLI), even when refresh is requested.
  const offline = Boolean(args.offline) || isOfflineMode({ config, env });
  const includeHints = verbose ? args.include_hints !== false : args.include_hints === true;

  const [hardware, localEndpoints, updateCheck] = await Promise.all([
    probeHwImpl({ refresh, anyAge: Boolean(args.cached_hardware), signal }),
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
            repoName: resolveProjectName({ config, runtime }),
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
  const compactStats = (raw, { includeLists = false } = {}) => {
    if (!raw || typeof raw !== "object") return raw;
    if (verbose) return raw;
    return {
      total_calls: raw.total_calls,
      local_calls: raw.local_calls,
      cloud_calls: raw.cloud_calls,
      local_share_pct: raw.local_share_pct,
      context_tokens_avoided: raw.context_tokens_avoided,
      context_avoided_pct: raw.context_avoided_pct,
      total_estimated_cost_usd: raw.total_estimated_cost_usd,
      total_frontier_baseline_usd: raw.total_frontier_baseline_usd,
      total_estimated_savings_usd: raw.total_estimated_savings_usd,
      ...(raw.redactions_applied_total > 0 ? { redactions_applied_total: raw.redactions_applied_total } : {}),
      ...(raw.secrets_blocked_total > 0 ? { secrets_blocked_total: raw.secrets_blocked_total } : {}),
      ...(raw.rate_limit_hits_total > 0 ? { rate_limit_hits_total: raw.rate_limit_hits_total } : {}),
      ...(includeLists
        ? {
            by_model: (raw.by_model || []).map((m) => ({
              backend_id: m.backend_id,
              model: m.model,
              tier: m.tier,
              locality: m.locality,
              calls: m.calls,
              ...(m.succeeded_calls !== m.calls ? { succeeded_calls: m.succeeded_calls } : {}),
              prompt_tokens: m.prompt_tokens,
              completion_tokens: m.completion_tokens,
              avg_latency_ms: m.avg_latency_ms,
              ...(m.estimated_cost_usd > 0 ? { estimated_cost_usd: m.estimated_cost_usd } : {}),
              estimated_savings_usd: m.estimated_savings_usd,
            })),
            recent_tasks: raw.recent_tasks || [],
          }
        : {}),
    };
  };
  const compactOpts = verbose
    ? {}
    : { maxModels: 5, maxRecentTasks: 5, compactTasks: true };
  const rawTelemetry =
    ledger && typeof ledger.getSessionStats === "function"
      ? ledger.getSessionStats({ sessionId, ...compactOpts })
      : null;
  const rawTelemetry7d =
    ledger && typeof ledger.getSessionStats === "function"
      ? ledger.getSessionStats({
          days: 7,
          ...(verbose ? {} : { maxModels: 0, maxRecentTasks: 0, compactTasks: true }),
        })
      : null;
  const rawTelemetryAll =
    ledger && typeof ledger.getSessionStats === "function"
      ? ledger.getSessionStats(
          verbose
            ? {}
            : rawTelemetry && rawTelemetry.total_calls > 0
              ? { maxModels: 0, maxRecentTasks: 0, compactTasks: true }
              : compactOpts
        )
      : null;
  const telemetry = compactStats(rawTelemetry, { includeLists: true });
  const telemetry7d = compactStats(rawTelemetry7d, { includeLists: false });
  const telemetryAll = compactStats(rawTelemetryAll, {
    includeLists: !rawTelemetry || rawTelemetry.total_calls === 0,
  });
  const tuningHints =
    includeHints && ledger ? ledger.getTuningHints({ config, hardware }) : undefined;

  const compactHardware =
    verbose || !hardware || typeof hardware !== "object"
      ? hardware
      : {
          ...(hardware.platform ? { platform: hardware.platform } : {}),
          ...(hardware.accelerator ? { accelerator: hardware.accelerator } : {}),
          ...(hardware.gpu_count !== undefined ? { gpu_count: hardware.gpu_count } : {}),
          ...(hardware.total_vram_mib !== undefined ? { total_vram_mib: hardware.total_vram_mib } : {}),
          ...(hardware.free_vram_mib !== undefined ? { free_vram_mib: hardware.free_vram_mib } : {}),
          ...(hardware.total_ram_mib !== undefined ? { total_ram_mib: hardware.total_ram_mib } : {}),
          ...(hardware.free_ram_mib !== undefined ? { free_ram_mib: hardware.free_ram_mib } : {}),
          ...(hardware.power_source ? { power_source: hardware.power_source } : {}),
          ...(hardware.battery_percent != null ? { battery_percent: hardware.battery_percent } : {}),
          ...(hardware.gpu_temp_c != null ? { gpu_temp_c: hardware.gpu_temp_c } : {}),
        };

  const compactEndpoints =
    !Array.isArray(localEndpoints)
      ? localEndpoints
      : verbose
        ? localEndpoints.map((ep) => ({
            ...ep,
            configured: (config.local_backends || []).some((b) => b?.id === ep.id && b.enabled !== false),
          }))
        : localEndpoints.map((ep) => ({
          id: ep.id,
          reachable: Boolean(ep.reachable),
          ...(ep.cached !== undefined ? { cached: Boolean(ep.cached) } : {}),
        }));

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

  // The ledger path contains the user's home folder, so it stays out of the reply.
  const { ledger_path: _ledgerPath, ...publicScorecard } = scorecard || {};
  const compactScorecard = verbose && scorecard ? publicScorecard : null;

  const compactHeadroom =
    !headroom || typeof headroom !== "object"
      ? headroom
      : verbose
      ? { ...headroom, min_free_vram_mib: config.min_free_vram_mib }
      : {
          ok: Boolean(headroom.ok),
          ...(headroom.reason ? { reason: headroom.reason } : {}),
        };

  const compactCloudKeys = verbose
    ? cloudKeysPresent
    : Object.fromEntries(Object.entries(cloudKeysPresent || {}).filter(([, v]) => Boolean(v)));

  const compactUpdateCheck =
    verbose || !updateCheck
      ? updateCheck
      : updateCheck.update_available
        ? updateCheck
        : updateCheck.skipped
          ? { skipped: true }
          : null;

  const result = {
    ok: true,
    compact: !verbose,
    server_version: SERVER_VERSION,
    active_preset: config.active_preset || "local-only",
    privacy_mode: config.privacy_mode || "local-only",
    ...(verbose || config.cloud_spend_opt_in ? { cloud_spend_opt_in: Boolean(config.cloud_spend_opt_in) } : {}),
    ...(verbose || Number(config.max_cost_usd ?? 0) > 0 ? { max_cost_usd: Number(config.max_cost_usd ?? 0) } : {}),
    ...(verbose || config.allow_adapters ? { allow_adapters: Boolean(config.allow_adapters) } : {}),
    hardware: compactHardware,
    headroom: compactHeadroom,
    local_endpoints: compactEndpoints,
    ...(Object.keys(compactCloudKeys).length > 0 ? { cloud_keys_present: compactCloudKeys } : {}),
    capabilities: candidates.map((c) =>
      verbose
        ? {
            candidate_id: c.candidate_id,
            backend_id: c.backend_id,
            model: c.model,
            modalities: c.modalities,
            vision: Array.isArray(c.modalities) && c.modalities.includes("image"),
            ...(c.vision_note ? { vision_note: c.vision_note } : {}),
            locality: c.locality,
            cost_tier: c.cost_tier,
            ...(c.public_only ? { public_only: true } : {}),
            // Report only what the config declares. The router fills in a default for its own checks,
            // and only OpenRouter requests carry the zero-retention rule.
            ...(config.cloud_providers?.[c.backend_id]?.data_retention ? { data_retention: c.data_retention } : {}),
            ...(c.enforce_zdr && isOpenRouterEndpoint(c.base_url) ? { enforce_zdr: true } : {}),
            tier: c.tier,
            context_window: c.context_window,
            reachable: c.reachable,
          }
        : {
            backend_id: c.backend_id,
            model: c.model,
            ...(Array.isArray(c.modalities) && c.modalities.includes("image") ? { vision: true } : {}),
            locality: c.locality,
            ...(c.public_only ? { public_only: true } : {}),
            tier: c.tier,
            reachable: c.reachable,
          }
    ),
    ...(verbose || adapterSummaries.length > 0 ? { adapters: adapterSummaries } : {}),
    ...(verbose ? { managed_local_servers: localManager ? localManager.getManagedState() : {} } : {}),
    ...(sessionId ? { session_id: sessionId } : {}),
    ...(compactScorecard ? { scorecard: compactScorecard } : {}),
    ...(telemetry ? { telemetry } : {}),
    ...(telemetry7d ? { telemetry_7d: telemetry7d } : {}),
    ...(telemetryAll ? { telemetry_all: telemetryAll } : {}),
    ...(verbose && typeof ledger?.getDailyStats === "function" ? { telemetry_daily: ledger.getDailyStats() } : {}),
    ...(tuningHints !== undefined ? { tuning_hints: tuningHints } : {}),
    ...(compactUpdateCheck ? { update_check: compactUpdateCheck } : {}),
    provenance,
  };

  if (!verbose) {
    // Drop the oldest tasks, then the least-used models, until the reply fits. Totals still count them.
    // With many services on, the last task and model go too, but only to stay within the promise.
    const size = () => Buffer.byteLength(JSON.stringify(result), "utf8");
    for (const [key, keep, limit] of [
      ["recent_tasks", 1, COMPACT_TARGET_BYTES],
      ["by_model", 1, COMPACT_TARGET_BYTES],
      ["recent_tasks", 0, COMPACT_MAX_BYTES],
      ["by_model", 0, COMPACT_MAX_BYTES],
    ]) {
      for (const rows of [telemetry?.[key], telemetryAll?.[key]]) {
        while (rows?.length > keep && size() > limit) rows.pop();
      }
    }
  }
  return result;
}
