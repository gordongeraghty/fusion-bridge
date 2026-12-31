import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_CONFIG,
  STARTER_PRESETS,
  getConfigPath,
  validateConfig,
} from "../contracts/config_schema.mjs";
import { detectCloudEnvKeys, probeLocalEndpoints } from "../discovery/endpoints.mjs";
import { probeHardware } from "../discovery/hardware.mjs";
import { isLoopbackUrl, validateBaseUrl } from "../safety/ssrf.mjs";
import { writeFileAtomicWithBackup } from "./atomic_write.mjs";
import { detectHostConfigs, runHostInit } from "./hosts.mjs";

const CLOUD_KEY_TO_PROVIDER = Object.freeze({
  OPENAI_API_KEY: "openai",
  ANTHROPIC_API_KEY: "anthropic",
  GEMINI_API_KEY: "gemini",
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deepClone(value) {
  return structuredClone(value);
}

function readExistingConfigFile(configPath) {
  if (!configPath || !fs.existsSync(configPath)) {
    return { exists: false, raw: null, error: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (!isPlainObject(parsed)) {
      return {
        exists: true,
        raw: null,
        error: `Existing config at "${configPath}" is not a JSON object.`,
      };
    }
    return { exists: true, raw: parsed, error: null };
  } catch (err) {
    return {
      exists: true,
      raw: null,
      error: `Failed to parse existing config at "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function hasCustomConfigFields(existingRaw) {
  if (!isPlainObject(existingRaw)) return false;
  if (isPlainObject(existingRaw.custom_presets) && Object.keys(existingRaw.custom_presets).length > 0) {
    return true;
  }
  if (Array.isArray(existingRaw.adapters) && existingRaw.adapters.length > 0) {
    return true;
  }
  if (isPlainObject(existingRaw.roles) && Object.keys(existingRaw.roles).length > 0) {
    return true;
  }
  const knownSchemaKeys = new Set([
    ...Object.keys(DEFAULT_CONFIG),
    "allow_adapters",
    "escalation_enabled",
  ]);
  for (const key of Object.keys(existingRaw)) {
    if (!knownSchemaKeys.has(key)) {
      return true;
    }
  }
  if (Array.isArray(existingRaw.local_backends)) {
    const defaultIds = new Set(DEFAULT_CONFIG.local_backends.map((b) => b.id));
    for (const backend of existingRaw.local_backends) {
      if (!isPlainObject(backend)) continue;
      if (!defaultIds.has(backend.id)) return true;
      const def = DEFAULT_CONFIG.local_backends.find((b) => b.id === backend.id);
      if (
        def &&
        (backend.base_url !== def.base_url ||
          backend.fast_model !== def.fast_model ||
          backend.deep_model !== def.deep_model ||
          backend.auto_manage !== def.auto_manage ||
          (backend.llama_models_preset && backend.llama_models_preset !== def.llama_models_preset))
      ) {
        return true;
      }
    }
  }
  if (isPlainObject(existingRaw.cloud_providers)) {
    for (const [provider, entry] of Object.entries(existingRaw.cloud_providers)) {
      if (!Object.hasOwn(DEFAULT_CONFIG.cloud_providers, provider)) return true;
      const def = DEFAULT_CONFIG.cloud_providers[provider];
      if (
        isPlainObject(entry) &&
        (entry.base_url !== def.base_url ||
          entry.model !== def.model ||
          entry.frontier_model !== def.frontier_model ||
          entry.enabled !== def.enabled)
      ) {
        return true;
      }
    }
  }
  return false;
}

function extractExtraTopLevelFields(existingRaw) {
  if (!isPlainObject(existingRaw)) return {};
  const knownSchemaKeys = new Set([
    ...Object.keys(DEFAULT_CONFIG),
    "allow_adapters",
    "escalation_enabled",
  ]);
  const extras = {};
  for (const [k, v] of Object.entries(existingRaw)) {
    if (!knownSchemaKeys.has(k) && k !== "api_key") {
      extras[k] = deepClone(v);
    }
  }
  return extras;
}

function getAvailablePresets(existingRaw) {
  const presets = {};
  for (const [name, def] of Object.entries(STARTER_PRESETS)) {
    presets[name] = { ...def, source: "starter" };
  }
  if (isPlainObject(existingRaw?.custom_presets)) {
    for (const [name, def] of Object.entries(existingRaw.custom_presets)) {
      if (isPlainObject(def)) {
        presets[name] = {
          privacy_mode: def.privacy_mode ?? "local-only",
          cloud_spend_opt_in: Boolean(def.cloud_spend_opt_in),
          max_cost_usd: typeof def.max_cost_usd === "number" ? def.max_cost_usd : 0,
          allow_adapters: Boolean(def.allow_adapters),
          escalation_enabled: Boolean(def.escalation_enabled),
          description: def.description ?? "Custom user preset",
          source: "custom",
        };
      }
    }
  }
  return presets;
}

function formatDiscoverySummary({ hardware, endpoints, cloudKeys, detectedHosts }) {
  const lines = [];
  lines.push("Machine Auto-Discovery:");

  const gpuDesc =
    hardware?.accelerator && hardware.accelerator !== "cpu-only"
      ? `${hardware.accelerator} (${hardware.gpu_count}x, ${hardware.free_vram_mib}/${hardware.total_vram_mib} MiB VRAM free)`
      : `cpu-only (${hardware?.free_ram_mib ?? 0}/${hardware?.total_ram_mib ?? 0} MiB RAM free)`;
  lines.push(
    `  Hardware : ${hardware?.platform ?? process.platform}/${hardware?.arch ?? process.arch} | ${hardware?.cpu_cores ?? "?"} cores | ${gpuDesc}`
  );

  const reachable = (endpoints || []).filter((ep) => ep?.reachable);
  if (reachable.length > 0) {
    lines.push("  Local AI : reachable endpoints:");
    for (const ep of reachable) {
      const models =
        Array.isArray(ep.model_ids) && ep.model_ids.length > 0
          ? ep.model_ids.slice(0, 5).join(", ") + (ep.model_ids.length > 5 ? ", ..." : "")
          : "(no models listed)";
      lines.push(`    - ${ep.id} (${ep.base_url}): ${models}`);
    }
  } else {
    lines.push("  Local AI : no local inference servers detected on standard loopback ports");
  }

  const presentKeys = Object.entries(cloudKeys || {})
    .filter(([, present]) => Boolean(present))
    .map(([key]) => key);
  lines.push(
    `  Env Keys : ${presentKeys.length > 0 ? presentKeys.join(", ") : "none detected"} (presence-only; values are never read or saved)`
  );

  if (detectedHosts?.opencode?.detected) {
    const paths = detectedHosts.opencode.configs.map((c) => c.path).join(", ");
    lines.push(`  Hosts    : OpenCode config detected (${paths})`);
  }

  return `${lines.join("\n")}\n`;
}

function createPromptReader(stdin, stdout) {
  if (stdin?.isTTY) {
    const rl = readline.createInterface({ input: stdin, output: stdout });
    return {
      async ask(promptText) {
        try {
          return await rl.question(promptText);
        } catch {
          return "";
        }
      },
      close() {
        rl.close();
      },
    };
  }

  // Piped/non-TTY input: buffer lines via node:readline/promises so multi-line stdin is never dropped
  const rl = readline.createInterface({ input: stdin, crlfDelay: Infinity });
  const bufferedLines = [];
  const waiters = [];
  let closed = false;

  rl.on("line", (line) => {
    if (waiters.length > 0) {
      const resolve = waiters.shift();
      resolve(line);
    } else {
      bufferedLines.push(line);
    }
  });

  rl.on("close", () => {
    closed = true;
    while (waiters.length > 0) {
      const resolve = waiters.shift();
      resolve("");
    }
  });

  return {
    async ask(promptText) {
      stdout.write(promptText);
      if (bufferedLines.length > 0) {
        return bufferedLines.shift();
      }
      if (closed) {
        return "";
      }
      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
    close() {
      rl.close();
    },
  };
}

function parseYesNo(answer, defaultValue) {
  const trimmed = String(answer ?? "").trim().toLowerCase();
  if (!trimmed) return defaultValue;
  if (["y", "yes", "true", "1"].includes(trimmed)) return true;
  if (["n", "no", "false", "0"].includes(trimmed)) return false;
  return defaultValue;
}

function parseCustomEndpointOrAdapter(rawInput) {
  const trimmed = String(rawInput ?? "").trim();
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    const check = validateBaseUrl(trimmed);
    if (!check.ok) {
      return { error: `Invalid endpoint URL: ${check.reason}` };
    }
    if (isLoopbackUrl(trimmed)) {
      return {
        kind: "local_backend",
        entry: {
          id: "custom-local",
          backend: "openai-compatible",
          base_url: trimmed,
          enabled: true,
          auto_manage: false,
          idle_stop_ms: 900000,
          num_ctx: 32768,
          fast_model: "",
          deep_model: "",
        },
      };
    }
    return {
      kind: "http_adapter",
      entry: {
        id: "custom-http-adapter",
        type: "http",
        url: trimmed,
        enabled: true,
        timeout_ms: 60000,
        capabilities: {
          modalities: ["text", "compute"],
          locality: "adapter",
          cost_tier: "low",
          tier: "compute",
        },
      },
    };
  }

  // Treat as CLI adapter command (e.g. "python3 adapters/examples/cli_adapter_template.py")
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const [command, ...args] = tokens;
  return {
    kind: "cli_adapter",
    entry: {
      id: "custom-cli-adapter",
      type: "cli",
      command,
      args,
      enabled: true,
      timeout_ms: 60000,
      capabilities: {
        modalities: ["text", "compute"],
        locality: "adapter",
        cost_tier: "low",
        tier: "compute",
      },
    },
  };
}

function mergeDiscoveredEndpoints(localBackends, discoveredEndpoints) {
  const list = deepClone(localBackends);
  for (const ep of discoveredEndpoints || []) {
    if (!ep?.reachable) continue;
    const existing = list.find((b) => b.id === ep.id || b.base_url === ep.base_url);
    const firstModel = Array.isArray(ep.model_ids) && ep.model_ids.length > 0 ? ep.model_ids[0] : "";
    if (existing) {
      if (!existing.fast_model && firstModel) {
        existing.fast_model = firstModel;
      }
    } else {
      list.push({
        id: ep.id,
        backend: ep.backend || ep.id,
        base_url: ep.base_url,
        enabled: true,
        auto_manage: false,
        idle_stop_ms: 900000,
        num_ctx: ep.capabilities?.max_context_window || 32768,
        fast_model: firstModel,
        deep_model: "",
      });
    }
  }
  return list;
}

function applyDetectedCloudProviders(cloudProviders, cloudKeys, cloudSpendOptIn, existingCloudProviders) {
  const merged = deepClone(cloudProviders);
  if (!cloudSpendOptIn) {
    return merged;
  }
  for (const [envKey, providerName] of Object.entries(CLOUD_KEY_TO_PROVIDER)) {
    if (!cloudKeys?.[envKey]) continue;
    if (!merged[providerName]) continue;
    // Respect explicit user choice if already present in existing config
    const hadExplicitSetting =
      isPlainObject(existingCloudProviders?.[providerName]) &&
      typeof existingCloudProviders[providerName].enabled === "boolean";
    if (!hadExplicitSetting) {
      merged[providerName].enabled = true;
    }
  }
  return merged;
}

/**
 * Runs optional, re-runnable onboarding (`fusion-bridge init`).
 * Discovers hardware/local servers/cloud env keys (presence-only), prompts interactively
 * (unless nonInteractive is true), merges without clobbering custom fields unless confirmed,
 * and writes validated config.json (schema_version: 1).
 *
 * @param {{
 *   nonInteractive?: boolean,
 *   yes?: boolean,
 *   dryRun?: boolean,
 *   preset?: string,
 *   configPath?: string,
 *   overwrite?: boolean,
 *   offline?: boolean,
 *   json?: boolean,
 *   env?: Record<string, string | undefined>,
 *   stdin?: NodeJS.ReadableStream,
 *   stdout?: NodeJS.WritableStream,
 *   stderr?: NodeJS.WritableStream,
 *   deps?: {
 *     probeHardware?: Function,
 *     probeLocalEndpoints?: Function,
 *     detectCloudEnvKeys?: Function,
 *   }
 * }} [options]
 */
function writeInitError({ json, stdout, stderr, error, errors, stderrText, configPath, discovery }) {
  if (json) {
    stdout.write(
      `${JSON.stringify(
        {
          ok: false,
          error,
          errors,
          ...(configPath ? { config_path: configPath } : {}),
          ...(discovery ? { discovery } : {}),
        },
        null,
        2
      )}\n`
    );
  } else {
    stderr.write(stderrText ?? `Error: ${error}\n`);
  }
}

export async function runInit(options = {}) {
  const env = options.env ?? process.env;
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  if (typeof options.host === "string" && options.host.trim().length > 0) {
    return runHostInit({
      host: options.host,
      dryRun: options.dryRun,
      project: options.project,
      offline: options.offline,
      json: options.json,
      cwd: options.cwd,
      homeDir: options.homeDir,
      llamaUrl: options.llamaUrl,
      env,
      stdout,
      stderr,
    });
  }
  const deps = options.deps ?? {};
  const nonInteractive = Boolean(options.nonInteractive || options.yes);
  const dryRun = Boolean(options.dryRun);
  const offline = Boolean(options.offline) || String(env?.FUSION_OFFLINE ?? "").trim() === "1";
  const configPath =
    typeof options.configPath === "string" && options.configPath.trim().length > 0
      ? path.resolve(options.configPath.trim())
      : getConfigPath(env);

  const probeHwImpl = deps.probeHardware ?? probeHardware;
  const probeEpImpl = deps.probeLocalEndpoints ?? probeLocalEndpoints;
  const detectKeysImpl = deps.detectCloudEnvKeys ?? detectCloudEnvKeys;

  const existing = readExistingConfigFile(configPath);
  if (existing.error && !options.overwrite) {
    writeInitError({
      json: options.json,
      stdout,
      stderr,
      error: existing.error,
      errors: [existing.error],
      stderrText: `Error: ${existing.error}\nPass --overwrite to replace the invalid file.\n`,
      configPath,
    });
    return {
      ok: false,
      exitCode: 1,
      configPath,
      errors: [existing.error],
    };
  }

  if (!nonInteractive) {
    const hasBufferedInjectedInput =
      stdin !== process.stdin &&
      typeof stdin?.readableLength === "number" &&
      stdin.readableLength > 0;
    if (!stdin?.isTTY && !hasBufferedInjectedInput) {
      const msg =
        "Non-interactive stdin detected (not a TTY). Re-run with --non-interactive (or --yes / -y) and optional --preset <name>.";
      writeInitError({
        json: options.json,
        stdout,
        stderr,
        error: msg,
        errors: [msg],
        configPath,
      });
      return {
        ok: false,
        exitCode: 1,
        configPath,
        errors: [msg],
      };
    }
  }

  const existingRaw = existing.raw;
  const availablePresets = getAvailablePresets(existingRaw);
  const presetNames = Object.keys(availablePresets);

  // Run safe auto-discovery
  const [hardware, endpoints] = await Promise.all([
    probeHwImpl({ timeoutMs: 2000 }).catch(() => ({
      platform: process.platform,
      arch: process.arch,
      cpu_cores: 1,
      total_ram_mib: 0,
      free_ram_mib: 0,
      accelerator: "cpu-only",
      gpu_count: 0,
      total_vram_mib: 0,
      free_vram_mib: 0,
    })),
    offline
      ? Promise.resolve([])
      : probeEpImpl(existingRaw ?? DEFAULT_CONFIG, { timeoutMs: 1200 }).catch(() => []),
  ]);
  const cloudKeys = detectKeysImpl(env);
  const detectedHosts = detectHostConfigs({ cwd: options.cwd, homeDir: options.homeDir, env });
  const discovery = {
    hardware,
    local_endpoints: endpoints,
    cloud_keys_present: cloudKeys,
    detected_hosts: detectedHosts,
  };

  if (!options.json) {
    stdout.write(formatDiscoverySummary({ hardware, endpoints, cloudKeys, detectedHosts }));
  }

  let selectedPreset =
    typeof options.preset === "string" && options.preset.trim().length > 0
      ? options.preset.trim()
      : existingRaw?.active_preset && Object.hasOwn(availablePresets, existingRaw.active_preset)
        ? existingRaw.active_preset
        : "local-only";

  let overwriteCustom = Boolean(options.overwrite);
  let chosenCloudSpendOptIn;
  let chosenMaxCostUsd;
  let customAddition = null;

  if (nonInteractive) {
    if (!Object.hasOwn(availablePresets, selectedPreset)) {
      const msg = `Unknown preset "${selectedPreset}". Available presets: ${presetNames.join(", ")}.`;
      writeInitError({
        json: options.json,
        stdout,
        stderr,
        error: msg,
        errors: [msg],
        configPath,
        discovery,
      });
      return { ok: false, exitCode: 1, configPath, discovery, errors: [msg] };
    }
    const presetDef = availablePresets[selectedPreset];
    chosenCloudSpendOptIn = presetDef.cloud_spend_opt_in;
    chosenMaxCostUsd = presetDef.max_cost_usd;
  } else {
    const promptReader = createPromptReader(stdin, stdout);
    const askLine = (promptText) => promptReader.ask(promptText);

    try {
      // Prompt 1: Preset selection
      if (!options.json) {
        stdout.write("\nAvailable presets:\n");
        presetNames.forEach((name, idx) => {
          stdout.write(`  ${idx + 1}. ${name} — ${availablePresets[name].description}\n`);
        });
      }

      const presetAnswer = (
        await askLine(`\n1) Choose preset [${selectedPreset}]: `)
      ).trim();
      if (presetAnswer) {
        const asIdx = Number(presetAnswer);
        if (Number.isInteger(asIdx) && asIdx >= 1 && asIdx <= presetNames.length) {
          selectedPreset = presetNames[asIdx - 1];
        } else if (Object.hasOwn(availablePresets, presetAnswer)) {
          selectedPreset = presetAnswer;
        } else {
          const msg = `Unknown preset "${presetAnswer}". Available presets: ${presetNames.join(", ")}.`;
          writeInitError({
            json: options.json,
            stdout,
            stderr,
            error: msg,
            errors: [msg],
            configPath,
            discovery,
          });
          return { ok: false, exitCode: 1, configPath, discovery, errors: [msg] };
        }
      }

      const presetDef = availablePresets[selectedPreset];

      // Prompt 2: Cloud spend opt-in
      const defaultSpendLabel = presetDef.cloud_spend_opt_in ? "Y/n" : "y/N";
      const spendAnswer = await askLine(
        `2) Enable paid cloud API opt-in? (preset default: ${presetDef.cloud_spend_opt_in ? "yes" : "no"}, max $${presetDef.max_cost_usd}) [${defaultSpendLabel}]: `
      );
      chosenCloudSpendOptIn = parseYesNo(spendAnswer, presetDef.cloud_spend_opt_in);
      chosenMaxCostUsd = chosenCloudSpendOptIn
        ? presetDef.max_cost_usd > 0
          ? presetDef.max_cost_usd
          : 0.5
        : 0.0;

      // Prompt 3: Optional custom endpoint or compute adapter
      const customAnswer = await askLine(
        "3) Optional custom endpoint URL or CLI adapter command (Enter to skip): "
      );
      if (customAnswer.trim()) {
        const parsedCustom = parseCustomEndpointOrAdapter(customAnswer);
        if (parsedCustom?.error) {
          stderr.write(`Warning: ${parsedCustom.error} (skipping custom entry)\n`);
        } else {
          customAddition = parsedCustom;
        }
      }

      // Preserve existing custom fields unless explicitly confirmed
      if (existing.exists && hasCustomConfigFields(existingRaw) && !overwriteCustom) {
        const overwriteAnswer = await askLine(
          "Existing custom config fields detected. Overwrite custom fields with preset defaults? [y/N]: "
        );
        overwriteCustom = parseYesNo(overwriteAnswer, false);
      }
    } finally {
      promptReader.close();
    }
  }

  const presetDef = availablePresets[selectedPreset];
  const preserveExisting = existing.exists && isPlainObject(existingRaw) && !overwriteCustom;

  const baseForMerge = preserveExisting ? deepClone(existingRaw) : deepClone(DEFAULT_CONFIG);

  const effectivePrivacyMode =
    !chosenCloudSpendOptIn && presetDef.privacy_mode === "cloud"
      ? "local-only"
      : presetDef.privacy_mode;

  const mergedRaw = {
    ...baseForMerge,
    schema_version: CONFIG_SCHEMA_VERSION,
    active_preset: selectedPreset,
    privacy_mode: effectivePrivacyMode,
    cloud_spend_opt_in: chosenCloudSpendOptIn,
    max_cost_usd: chosenMaxCostUsd,
    allow_adapters:
      customAddition && customAddition.kind !== "local_backend"
        ? true
        : preserveExisting && typeof existingRaw.allow_adapters === "boolean" && existingRaw.adapters?.length > 0
          ? existingRaw.allow_adapters
          : presetDef.allow_adapters,
    escalation_enabled: presetDef.escalation_enabled,
    local_backends: mergeDiscoveredEndpoints(
      Array.isArray(baseForMerge.local_backends)
        ? baseForMerge.local_backends
        : DEFAULT_CONFIG.local_backends,
      endpoints
    ),
    cloud_providers: applyDetectedCloudProviders(
      isPlainObject(baseForMerge.cloud_providers)
        ? baseForMerge.cloud_providers
        : DEFAULT_CONFIG.cloud_providers,
      cloudKeys,
      chosenCloudSpendOptIn,
      preserveExisting ? existingRaw.cloud_providers : null
    ),
    custom_presets:
      preserveExisting && isPlainObject(existingRaw.custom_presets)
        ? deepClone(existingRaw.custom_presets)
        : {},
    adapters:
      preserveExisting && Array.isArray(existingRaw.adapters)
        ? deepClone(existingRaw.adapters)
        : [],
    ...(preserveExisting && isPlainObject(existingRaw.roles)
      ? { roles: deepClone(existingRaw.roles) }
      : {}),
  };

  if (customAddition) {
    if (customAddition.kind === "local_backend") {
      const idx = mergedRaw.local_backends.findIndex(
        (b) => b.id === customAddition.entry.id || b.base_url === customAddition.entry.base_url
      );
      if (idx !== -1) {
        mergedRaw.local_backends[idx] = { ...mergedRaw.local_backends[idx], ...customAddition.entry };
      } else {
        mergedRaw.local_backends.push(customAddition.entry);
      }
    } else if (customAddition.kind === "http_adapter" || customAddition.kind === "cli_adapter") {
      const idx = mergedRaw.adapters.findIndex((a) => a.id === customAddition.entry.id);
      if (idx !== -1) {
        mergedRaw.adapters[idx] = customAddition.entry;
      } else {
        mergedRaw.adapters.push(customAddition.entry);
      }
    }
  }

  const validation = validateConfig(mergedRaw);
  if (!validation.ok) {
    const msg = `Generated config failed validation: ${validation.errors.join(" ")}`;
    writeInitError({
      json: options.json,
      stdout,
      stderr,
      error: msg,
      errors: validation.errors,
      configPath,
      discovery,
    });
    return {
      ok: false,
      exitCode: 1,
      configPath,
      discovery,
      errors: validation.errors,
    };
  }

  // Re-attach preserved extra user fields (non-secret metadata) when not overwriting
  const extraFields = preserveExisting ? extractExtraTopLevelFields(existingRaw) : {};
  const finalConfig = {
    ...validation.config,
    ...extraFields,
  };

  // --overwrite resets every custom field. Losing a project rule lifts a block, so say so.
  if (!preserveExisting && existingRaw?.project_rules !== undefined) {
    stderr.write(
      `Warning: project_rules is removed with the other custom fields.${dryRun ? "" : ` The old file is kept at ${configPath}.bak.`}\n`
    );
  }

  if (!dryRun) {
    writeFileAtomicWithBackup(configPath, `${JSON.stringify(finalConfig, null, 2)}\n`);
  }

  if (options.json) {
    stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          dry_run: dryRun,
          wrote: !dryRun,
          config_path: configPath,
          preserved_custom_fields: preserveExisting,
          config: finalConfig,
          discovery,
        },
        null,
        2
      )}\n`
    );
  } else {
    const actionLabel = dryRun ? "Dry run (no files written). Would save" : "Saved";
    stdout.write(
      `\n${actionLabel} Fusion Bridge config (schema_version: ${finalConfig.schema_version}) to ${configPath}\n` +
        `Active preset: ${finalConfig.active_preset} | privacy_mode: ${finalConfig.privacy_mode} | cloud_spend_opt_in: ${finalConfig.cloud_spend_opt_in} | max_cost_usd: $${finalConfig.max_cost_usd}\n`
    );
  }

  return {
    ok: true,
    exitCode: 0,
    dryRun,
    wrote: !dryRun,
    configPath,
    preservedCustomFields: preserveExisting,
    config: finalConfig,
    discovery,
  };
}
