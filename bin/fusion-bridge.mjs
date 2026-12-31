#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runDoctor } from "../src/cli/doctor.mjs";
import { SUPPORTED_HOSTS } from "../src/cli/hosts.mjs";
import { runInit } from "../src/cli/init.mjs";
import { runServices } from "../src/cli/services.mjs";
import { runStats } from "../src/cli/stats.mjs";
import { loadConfig } from "../src/contracts/config_schema.mjs";
import { getRegisteredTools } from "../src/contracts/tool_schemas.mjs";
import { readPackageVersion } from "../src/contracts/version.mjs";
import { startMcpServer } from "../src/mcp/server.mjs";
import { checkForUpdates } from "../src/observability/update_check.mjs";
import { isOfflineMode } from "../src/safety/offline.mjs";
import { runStatusTool } from "../src/tools/status.mjs";

// The current folder is the user's project. Without this, Windows looks there before PATH for every program
// that is started by name. Node 22 and newer obey it, 18 and 20 do not. So it is only a second guard:
// src/safety/find_program.mjs looks up every program named without a folder, and starts it by its full path.
if (process.platform === "win32") {
  process.env.NoDefaultCurrentDirectoryInExePath = "1";
}

const SUPPORTED_COMMANDS = new Set(["serve", "init", "services", "doctor", "status", "stats"]);

export const CLI_VERSION = readPackageVersion();

export function formatHelpText() {
  return [
    `fusion-bridge v${CLI_VERSION} — Zero-dependency task, critique, and compute routing MCP bridge`,
    "",
    "Usage:",
    "  fusion-bridge [command] [options]",
    "",
    "Commands:",
    "  serve            Start local stdio MCP server (default)",
    "  init             Run optional interactive machine scan and config setup",
    "  services         List, enable, or disable composable service bricks",
    "  doctor           Run Layer-1 safety, schema, parser, and reachability self-tests",
    "  status           Print active preset, policy state, hardware, tools, and update notice",
    "  stats            Show cost savings, context avoided, and per-model usage from ledger",
    "",
    "Options:",
    "  --config <path>      Override path to config.json",
    "  --host <name>        Connect one app: claude-code, cursor, codex, antigravity, gemini-cli, opencode",
    "  --llama-url <url>    Set the llama-server address in the app setup",
    "  --dry-run            Print host/services config output without writing files",
    "  --allow-cloud        Allow services enable to switch privacy_mode from local-only to hybrid",
    "  --opt-in-spend       Allow services enable on paid cloud bricks to set cloud_spend_opt_in=true",
    "  --max-cost-usd <n>   Optional spend cap override when enabling paid cloud bricks",
    "  --project            Set up only the current folder, with --host",
    "  --preset <name>      Preset name for init (local-only, budget-hybrid, cloud-multi-model, research-multicloud)",
    "  --non-interactive    Run init without interactive prompts (alias: -y, --yes)",
    "  --overwrite          Allow init to overwrite existing custom config fields",
    "  --offline            Skip network probes during doctor/status/init; set FUSION_OFFLINE=1 for host init",
    "  --refresh            Force live endpoint/adapter probe during status",
    "  --session            Filter stats to the most recent MCP session",
    "  --all                Show all-time stats across all recorded sessions",
    "  --days <n>           Filter stats to the last <n> day(s)",
    "  --json               Emit machine-readable JSON output for status/doctor/init/stats",
    "  -v, --version        Print fusion-bridge version and exit",
    "  -h, --help           Show this help message and exit",
    "",
  ].join("\n");
}

/**
 * Parses CLI arguments for bin/fusion-bridge.mjs.
 * @param {string[]} [argv]
 */
export function parseCliArgs(argv = process.argv.slice(2)) {
  const flags = {
    version: false,
    help: false,
    offline: false,
    json: false,
    nonInteractive: false,
    overwrite: false,
    refresh: false,
    session: false,
    all: false,
    days: null,
    preset: null,
    configPath: null,
    host: null,
    llamaUrl: null,
    dryRun: false,
    project: false,
    allowCloud: false,
    optInSpend: false,
    maxCostUsd: undefined,
  };
  const positionals = [];
  const unknownFlags = [];
  const missingValueFlags = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--version" || arg === "-v") {
      flags.version = true;
    } else if (arg === "--help" || arg === "-h") {
      flags.help = true;
    } else if (arg === "--offline") {
      flags.offline = true;
    } else if (arg === "--json") {
      flags.json = true;
    } else if (arg === "--non-interactive" || arg === "--yes" || arg === "-y") {
      flags.nonInteractive = true;
    } else if (arg === "--overwrite") {
      flags.overwrite = true;
    } else if (arg === "--dry-run") {
      flags.dryRun = true;
    } else if (arg === "--project") {
      flags.project = true;
    } else if (arg === "--allow-cloud") {
      flags.allowCloud = true;
    } else if (arg === "--opt-in-spend") {
      flags.optInSpend = true;
    } else if (arg === "--max-cost-usd") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        missingValueFlags.push("--max-cost-usd");
      } else {
        flags.maxCostUsd = Number(next);
        i += 1;
      }
    } else if (arg.startsWith("--max-cost-usd=")) {
      const val = arg.slice("--max-cost-usd=".length);
      if (!val) {
        missingValueFlags.push("--max-cost-usd");
      } else {
        flags.maxCostUsd = Number(val);
      }
    } else if (arg === "--host") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        missingValueFlags.push("--host");
      } else {
        flags.host = next;
        i += 1;
      }
    } else if (arg.startsWith("--host=")) {
      const val = arg.slice("--host=".length);
      if (!val) {
        missingValueFlags.push("--host");
      } else {
        flags.host = val;
      }
    } else if (arg === "--llama-url") {
      const next = argv[i + 1];
      if (!next || !next.trim() || next.startsWith("-")) {
        missingValueFlags.push("--llama-url");
      } else {
        flags.llamaUrl = next.trim();
        i += 1;
      }
    } else if (arg.startsWith("--llama-url=")) {
      const val = arg.slice("--llama-url=".length).trim();
      if (!val) {
        missingValueFlags.push("--llama-url");
      } else {
        flags.llamaUrl = val;
      }
    } else if (arg === "--refresh") {
      flags.refresh = true;
    } else if (arg === "--session") {
      flags.session = true;
    } else if (arg === "--all") {
      flags.all = true;
    } else if (arg === "--days") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        missingValueFlags.push("--days");
      } else {
        flags.days = Number(next);
        i += 1;
      }
    } else if (arg.startsWith("--days=")) {
      const val = arg.slice("--days=".length);
      if (!val) {
        missingValueFlags.push("--days");
      } else {
        flags.days = Number(val);
      }
    } else if (arg === "--preset") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        missingValueFlags.push("--preset");
      } else {
        flags.preset = next;
        i += 1;
      }
    } else if (arg.startsWith("--preset=")) {
      const val = arg.slice("--preset=".length);
      if (!val) {
        missingValueFlags.push("--preset");
      } else {
        flags.preset = val;
      }
    } else if (arg === "--config") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        missingValueFlags.push("--config");
      } else {
        flags.configPath = next;
        i += 1;
      }
    } else if (arg.startsWith("--config=")) {
      const val = arg.slice("--config=".length);
      if (!val) {
        missingValueFlags.push("--config");
      } else {
        flags.configPath = val;
      }
    } else if (arg.startsWith("-")) {
      unknownFlags.push(arg);
    } else {
      positionals.push(arg);
    }
  }

  const firstPositional = positionals[0];
  if (firstPositional === "help") {
    flags.help = true;
  }

  const command = firstPositional && firstPositional !== "help" ? firstPositional : "serve";
  return { command, flags, positionals, unknownFlags, missingValueFlags };
}

function formatStatusText(summary) {
  const lines = [
    `fusion-bridge v${summary.version} | preset=${summary.active_preset} | privacy=${summary.privacy_mode} | tools=${summary.registered_tools.join(",")}`,
    `Cloud spend: opt_in=${summary.cloud_spend_opt_in} | max_cost_usd=$${summary.max_cost_usd} | adapters=${summary.allow_adapters}`,
  ];
  if (summary.hardware) {
    const hw = summary.hardware;
    const accel =
      hw.accelerator && hw.accelerator !== "cpu-only"
        ? `${hw.accelerator} (${hw.free_vram_mib}/${hw.total_vram_mib} MiB VRAM free)`
        : `cpu-only (${hw.free_ram_mib}/${hw.total_ram_mib} MiB RAM free)`;
    lines.push(`Hardware: ${hw.platform}/${hw.arch} | ${hw.cpu_cores} cores | ${accel}`);
  }
  if (summary.update_check?.notice) {
    lines.push(`Notice: ${summary.update_check.notice}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Executes the Fusion Bridge CLI dispatcher.
 * @param {string[]} [argv]
 * @param {{
 *   stdin?: NodeJS.ReadableStream,
 *   stdout?: NodeJS.WritableStream,
 *   stderr?: NodeJS.WritableStream,
 *   env?: Record<string, string | undefined>,
 *   deps?: object
 * }} [io]
 * @returns {Promise<number>} Exit code
 */
export async function runCli(argv = process.argv.slice(2), io = {}) {
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const deps = io.deps ?? {};

  const { command, flags, positionals, unknownFlags, missingValueFlags } = parseCliArgs(argv);

  if (flags.help) {
    stdout.write(formatHelpText());
    return 0;
  }

  if (flags.version) {
    stdout.write(`fusion-bridge ${CLI_VERSION}\n`);
    return 0;
  }

  const writeCliError = (msg) => {
    if (flags.json) {
      stdout.write(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
    } else {
      stderr.write(`${msg}\n`);
    }
  };

  if (missingValueFlags.length > 0) {
    writeCliError(
      `Missing value for option(s): ${missingValueFlags.join(", ")}.${
        missingValueFlags.includes("--host") ? ` --host takes one of: ${SUPPORTED_HOSTS.join(", ")}.` : ""
      } Run "fusion-bridge --help" for usage.`
    );
    return 1;
  }

  if (unknownFlags.length > 0) {
    writeCliError(
      `Unknown option(s): ${unknownFlags.join(", ")}. Run "fusion-bridge --help" for usage.`
    );
    return 1;
  }

  if (!SUPPORTED_COMMANDS.has(command)) {
    writeCliError(`Unknown command: "${command}". Run "fusion-bridge --help" for usage.`);
    return 1;
  }

  const configPath = flags.configPath ? path.resolve(flags.configPath) : undefined;

  if (command === "doctor") {
    const result = await runDoctor({
      offline: flags.offline,
      json: flags.json,
      configPath,
      version: CLI_VERSION,
      env,
      stdout,
      stderr,
      deps,
    });
    return result.exitCode;
  }

  if (command === "init") {
    const result = await runInit({
      nonInteractive: flags.nonInteractive,
      preset: flags.preset ?? undefined,
      configPath,
      host: flags.host ?? undefined,
      llamaUrl: flags.llamaUrl ?? undefined,
      dryRun: flags.dryRun,
      project: flags.project,
      overwrite: flags.overwrite,
      offline: flags.offline,
      json: flags.json,
      env,
      stdin,
      stdout,
      stderr,
      deps,
    });
    return result.exitCode;
  }

  if (command === "services") {
    const result = await runServices({
      action: positionals[1] || "list",
      targets: positionals.slice(2),
      configPath,
      dryRun: flags.dryRun,
      allowCloud: flags.allowCloud,
      optInSpend: flags.optInSpend,
      maxCostUsd: flags.maxCostUsd,
      offline: flags.offline,
      json: flags.json,
      env,
      stdout,
      stderr,
      deps,
    });
    return result.exitCode;
  }

  if (command === "stats") {
    if (flags.days !== null && (!Number.isInteger(flags.days) || flags.days <= 0)) {
      stderr.write('Invalid value for "--days": expected a positive integer.\n');
      return 1;
    }
    await runStats({
      session: flags.session,
      all: flags.all,
      days: flags.days,
      json: flags.json,
      configPath,
      env,
      stdout,
      ...(deps.ledger ? { ledger: deps.ledger } : {}),
    });
    return 0;
  }

  if (command === "status") {
    const activeConfig = loadConfig({ env, ...(configPath ? { configPath } : {}) });
    const tools = getRegisteredTools(activeConfig).map((t) => t.name);
    const offline = flags.offline || isOfflineMode({ config: activeConfig, env });

    const statusDeps = {
      ...deps,
      ...(offline
        ? {
            probeLocalEndpoints: async () => [],
            checkForUpdates: async () =>
              checkForUpdates({
                config: activeConfig,
                currentVersion: CLI_VERSION,
                env,
                offline: true,
              }),
          }
        : {
            checkForUpdates:
              deps.checkForUpdates ??
              (async () =>
                checkForUpdates({
                  config: activeConfig,
                  currentVersion: CLI_VERSION,
                  env,
                  offline: false,
                })),
          }),
    };

    const statusPayload = await runStatusTool(
      { refresh: flags.refresh, include_hints: true, verbose: true, offline },
      { config: activeConfig, env, repoRoot: process.cwd(), deps: statusDeps }
    );

    const summary = {
      version: CLI_VERSION,
      schema_version: activeConfig.schema_version,
      active_preset: activeConfig.active_preset,
      privacy_mode: activeConfig.privacy_mode,
      cloud_spend_opt_in: activeConfig.cloud_spend_opt_in,
      max_cost_usd: activeConfig.max_cost_usd,
      allow_adapters: activeConfig.allow_adapters,
      registered_tools: tools,
      hardware: statusPayload.hardware,
      local_endpoints: statusPayload.local_endpoints,
      cloud_keys_present: statusPayload.cloud_keys_present,
      adapters: statusPayload.adapters,
      ...(statusPayload.update_check ? { update_check: statusPayload.update_check } : {}),
    };

    if (flags.json) {
      stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      stdout.write(formatStatusText(summary));
    }
    return 0;
  }

  // Default: serve — clean stdio JSON-RPC MCP server (zero non-JSON-RPC output to stdout)
  const serveEnv = flags.offline ? { ...env, FUSION_OFFLINE: "1" } : env;
  loadConfig({ env: serveEnv, ...(configPath ? { configPath } : {}) });
  const handle = startMcpServer({
    env: serveEnv,
    ...(configPath ? { configPath } : {}),
    input: stdin,
    output: stdout,
    deps,
    registerSignals: io.registerSignals ?? true,
  });

  await new Promise((resolve) => {
    handle.rl.once("close", resolve);
  });
  return 0;
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url));

if (isMainModule) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`fusion-bridge error: ${err?.message || String(err)}\n`);
      process.exitCode = 1;
    });
}
