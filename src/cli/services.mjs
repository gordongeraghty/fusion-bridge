import fs from "node:fs";
import path from "node:path";
import { getConfigPath, loadConfig } from "../contracts/config_schema.mjs";
import {
  applyServiceBrickToggle,
  resolveEnabledServices,
} from "../contracts/service_catalog.mjs";
import { probeLocalEndpoints } from "../discovery/endpoints.mjs";
import { isOfflineMode } from "../safety/offline.mjs";
import { writeFileAtomicWithBackup } from "./atomic_write.mjs";

function formatServicesTable(services, config) {
  const lines = [
    `fusion-bridge services | privacy_mode=${config.privacy_mode} | cloud_spend_opt_in=${config.cloud_spend_opt_in} | max_cost_usd=$${config.max_cost_usd}`,
    "",
  ];
  for (const svc of services) {
    const state = svc.enabled ? "ENABLED " : "disabled";
    const ready = svc.ready ? "ready" : svc.enabled ? "not-ready" : "off";
    const keyInfo = svc.api_key_env
      ? ` key=${svc.key_present ? "set" : "missing"}(${svc.api_key_env})`
      : "";
    const paidInfo = svc.paid_model ? ` paid_model=${svc.paid_model}` : "";
    lines.push(
      `  [${state}] ${svc.id.padEnd(16)} ${svc.billing_isolation.padEnd(15)} ${ready}${keyInfo}${paidInfo}`
    );
  }
  return `${lines.join("\n")}\n`;
}

function parseServiceTargets(rawTargets = []) {
  const out = [];
  for (const raw of rawTargets) {
    for (const part of String(raw ?? "").split(",")) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

/**
 * Deterministic non-TTY Service Bricks CLI (`services list|enable|disable`).
 */
export async function runServices(options = {}) {
  const action = String(options.action || "list").trim().toLowerCase();
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const json = Boolean(options.json);
  const dryRun = Boolean(options.dryRun);
  const offline = Boolean(options.offline) || isOfflineMode({ env });
  const deps = options.deps ?? {};
  const configPath =
    typeof options.configPath === "string" && options.configPath.trim()
      ? path.resolve(options.configPath.trim())
      : getConfigPath(env);

  const writeError = (msg, errors = [msg]) => {
    if (json) {
      stdout.write(`${JSON.stringify({ ok: false, error: msg, errors }, null, 2)}\n`);
    } else {
      stderr.write(`Error: ${msg}\n`);
    }
  };

  if (!["list", "enable", "disable"].includes(action)) {
    const msg = `Unknown services action "${action}". Expected: list, enable, or disable.`;
    writeError(msg);
    return { ok: false, exitCode: 1, errors: [msg] };
  }

  let currentConfig;
  try {
    currentConfig = loadConfig({ env, configPath });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeError(msg);
    return { ok: false, exitCode: 1, errors: [msg] };
  }

  if (action === "list") {
    const probeEpImpl = deps.probeLocalEndpoints ?? probeLocalEndpoints;
    const endpoints = offline
      ? []
      : await probeEpImpl(currentConfig, { timeoutMs: 1200, env }).catch(() => []);
    const services = resolveEnabledServices(currentConfig, { endpoints, env });

    if (json) {
      stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            action: "list",
            config_path: configPath,
            privacy_mode: currentConfig.privacy_mode,
            cloud_spend_opt_in: currentConfig.cloud_spend_opt_in,
            max_cost_usd: currentConfig.max_cost_usd,
            services,
          },
          null,
          2
        )}\n`
      );
    } else {
      stdout.write(formatServicesTable(services, currentConfig));
    }
    return { ok: true, exitCode: 0, services, config: currentConfig };
  }

  const targets = parseServiceTargets(options.targets);
  const rawExisting = fs.existsSync(configPath)
    ? JSON.parse(fs.readFileSync(configPath, "utf8"))
    : currentConfig;

  const toggled = applyServiceBrickToggle(rawExisting, targets, {
    enable: action === "enable",
    allowCloud: Boolean(options.allowCloud),
    optInSpend: Boolean(options.optInSpend),
    maxCostUsd: options.maxCostUsd,
    env,
  });

  if (!toggled.ok) {
    writeError(toggled.errors.join(" "), toggled.errors);
    return { ok: false, exitCode: 1, errors: toggled.errors };
  }

  if (!dryRun) {
    writeFileAtomicWithBackup(configPath, `${JSON.stringify(toggled.config, null, 2)}\n`);
  }

  if (json) {
    stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          action,
          dry_run: dryRun,
          wrote: !dryRun,
          config_path: configPath,
          changed: toggled.changed,
          warnings: toggled.warnings,
          privacy_mode: toggled.config.privacy_mode,
          cloud_spend_opt_in: toggled.config.cloud_spend_opt_in,
          max_cost_usd: toggled.config.max_cost_usd,
          config: toggled.config,
        },
        null,
        2
      )}\n`
    );
  } else {
    const label = dryRun ? "Dry run (no files written)" : "Updated";
    stdout.write(
      `${label}: ${action} [${toggled.changed.map((c) => c.id).join(", ")}] in ${configPath}\n`
    );
    stdout.write(
      `Policy: privacy_mode=${toggled.config.privacy_mode} | cloud_spend_opt_in=${toggled.config.cloud_spend_opt_in} | max_cost_usd=$${toggled.config.max_cost_usd}\n`
    );
    for (const w of toggled.warnings) {
      stdout.write(`Warning: ${w}\n`);
    }
  }

  return {
    ok: true,
    exitCode: 0,
    dryRun,
    wrote: !dryRun,
    configPath,
    changed: toggled.changed,
    warnings: toggled.warnings,
    config: toggled.config,
  };
}
