import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_CONFIG,
  loadConfig,
  validateConfig,
} from "../contracts/config_schema.mjs";
import { getRegisteredTools } from "../contracts/tool_schemas.mjs";
import { readPackageVersion } from "../contracts/version.mjs";
import { detectCloudEnvKeys, parseLlamaModelsPreset, probeLocalEndpoints } from "../discovery/endpoints.mjs";
import { probeHardware } from "../discovery/hardware.mjs";
import { executeAdapter } from "../providers/adapter_client.mjs";
import { resolveProjectName } from "../safety/project_scope.mjs";
import { isLlamaServerBackend } from "../providers/local_manager.mjs";
import { isCloudKeyPresent } from "../router/capability_router.mjs";
import { evaluateAirlock } from "../safety/airlock.mjs";
import { redactSensitiveContent } from "../safety/redact.mjs";
import { safeFetch, validateBaseUrl } from "../safety/ssrf.mjs";
import { parseCritiqueVerdict } from "../tools/critique.mjs";
import { detectHostConfigs } from "./hosts.mjs";

const tok = (...parts) => parts.join("");

const SYNTHETIC_SECRETS = Object.freeze({
  openai: tok("sk-", "syntheticDoctorTestKey0123456789abcdef"),
  aws: tok("AKIA", "IOSFODNN7EXAMPLE"),
  github: tok("ghp_", "syntheticDoctorToken0123456789abcdef"),
  dbUri: tok("postgresql://", "synthetic_user:synthetic_pass@db.example.invalid:5432/app"),
  jwt: tok(
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.",
    "eyJzdWIiOiJzeW50aGV0aWMifQ.",
    "syntheticSignature12345"
  ),
  stripe: tok("sk_live_", "syntheticStripeKey0123456789"),
  nvidia: tok("nvapi-", "syntheticNvidiaKey0123456789abcdef"),
  groq: tok("gsk_", "syntheticGroqKey0123456789abcdef"),
  opencode: tok("oc_", "sk_syntheticid1_syntheticOpenCodeKey0123456789ab"),
});

function runSecretRedactionCheck(redactFn) {
  const payload = [
    "diff --git a/.env b/.env",
    "--- a/.env",
    "+++ b/.env",
    "+DB_PASSWORD=synthetic_env_password",
    "diff --git a/src/synthetic_probe.mjs b/src/synthetic_probe.mjs",
    "--- a/src/synthetic_probe.mjs",
    "+++ b/src/synthetic_probe.mjs",
    `+const openai = "${SYNTHETIC_SECRETS.openai}";`,
    `+const aws = "${SYNTHETIC_SECRETS.aws}";`,
    `+const gh = "${SYNTHETIC_SECRETS.github}";`,
    `+const db = "${SYNTHETIC_SECRETS.dbUri}";`,
    `+const jwt = "${SYNTHETIC_SECRETS.jwt}";`,
    `+const stripe = "${SYNTHETIC_SECRETS.stripe}";`,
    `+const nvidia = "${SYNTHETIC_SECRETS.nvidia}";`,
    `+const groq = "${SYNTHETIC_SECRETS.groq}";`,
    `+const opencode = "${SYNTHETIC_SECRETS.opencode}";`,
    "-----BEGIN PRIVATE KEY-----\nSYNTHETIC_PRIVATE_KEY_BODY\n-----END PRIVATE KEY-----",
  ].join("\n");

  const result = redactFn(payload);
  const leaked = [];

  for (const [name, token] of Object.entries(SYNTHETIC_SECRETS)) {
    if (typeof result?.text === "string" && result.text.includes(token)) {
      leaked.push(name);
    }
  }
  if (typeof result?.text === "string" && result.text.includes("SYNTHETIC_PRIVATE_KEY_BODY")) {
    leaked.push("private_key");
  }
  if (typeof result?.text === "string" && result.text.includes("synthetic_env_password")) {
    leaked.push("env_diff");
  }

  const ok =
    Boolean(result?.secretDetected) &&
    Number(result?.redactionsApplied ?? 0) >= 8 &&
    leaked.length === 0;

  return {
    id: "secret-redaction",
    name: "Layer-1 Synthetic Secret Redaction Trap",
    status: ok ? "pass" : "fail",
    ok,
    details: ok
      ? `Redacted ${result.redactionsApplied} synthetic secrets across ${(result.redactionTypes || []).join(", ")}.`
      : `Redaction trap failed (secretDetected=${Boolean(result?.secretDetected)}, redactions=${result?.redactionsApplied ?? 0}, leaked=${leaked.join(",") || "none"}).`,
    remediation: ok
      ? null
      : "Inspect src/safety/redact.mjs and ensure all synthetic credential patterns and .env diff hunks are stripped before dispatch.",
  };
}

function runAirlockCheck(rawAirlockFn) {
  // Self-test the rule set deterministically, independent of the caller's FUSION_OFFLINE env.
  const airlockFn = (params) => rawAirlockFn({ env: {}, ...params });
  const localOnlyCfg = {
    ...DEFAULT_CONFIG,
    active_preset: "local-only",
    privacy_mode: "local-only",
    cloud_spend_opt_in: false,
    max_cost_usd: 0,
  };
  const hybridOptInCfg = {
    ...DEFAULT_CONFIG,
    active_preset: "budget-hybrid",
    privacy_mode: "hybrid",
    cloud_spend_opt_in: true,
    max_cost_usd: 1.0,
    block_cloud_on_secret: true,
  };
  const hybridNoOptInCfg = {
    ...DEFAULT_CONFIG,
    active_preset: "budget-hybrid",
    privacy_mode: "hybrid",
    cloud_spend_opt_in: false,
    max_cost_usd: 0,
  };

  const cases = [
    {
      label: "local-only blocks cloud egress",
      res: airlockFn({
        targetUrl: "https://api.openai.com/v1",
        locality: "cloud",
        costTier: "low",
        estimatedCostUsd: 0.01,
        config: localOnlyCfg,
      }),
      expectAllowed: false,
      expectCode: "PRIVACY_AIRLOCK_BLOCKED",
    },
    {
      label: "confidential workload blocks cloud egress in hybrid mode",
      res: airlockFn({
        targetUrl: "https://api.openai.com/v1",
        locality: "cloud",
        costTier: "low",
        estimatedCostUsd: 0.01,
        confidentialityTier: "confidential",
        config: hybridOptInCfg,
      }),
      expectAllowed: false,
      expectCode: "PRIVACY_AIRLOCK_BLOCKED",
    },
    {
      label: "secretDetected blocks cloud egress (G12)",
      res: airlockFn({
        targetUrl: "https://api.openai.com/v1",
        locality: "cloud",
        costTier: "low",
        estimatedCostUsd: 0.01,
        secretDetected: true,
        config: hybridOptInCfg,
      }),
      expectAllowed: false,
      expectCode: "SECRET_EGRESS_BLOCKED",
    },
    {
      label: "unopted-in paid spend blocked",
      res: airlockFn({
        targetUrl: "https://api.openai.com/v1",
        locality: "cloud",
        costTier: "low",
        estimatedCostUsd: 0.01,
        config: hybridNoOptInCfg,
      }),
      expectAllowed: false,
      expectCode: "CLOUD_SPEND_OPT_IN_REQUIRED",
    },
    {
      label: "loopback local inference allowed",
      res: airlockFn({
        targetUrl: "http://127.0.0.1:8080/v1",
        locality: "local",
        costTier: "free",
        estimatedCostUsd: 0,
        config: localOnlyCfg,
      }),
      expectAllowed: true,
      expectCode: null,
    },
    {
      label: "public_only free cloud blocks internal confidentiality",
      res: airlockFn({
        targetUrl: "https://openrouter.ai/api/v1",
        locality: "cloud",
        costTier: "free",
        estimatedCostUsd: 0,
        confidentialityTier: "internal",
        publicOnly: true,
        config: hybridNoOptInCfg,
      }),
      expectAllowed: false,
      expectCode: "PRIVACY_AIRLOCK_BLOCKED",
    },
    {
      label: "public_only free cloud allows public confidentiality",
      res: airlockFn({
        targetUrl: "https://openrouter.ai/api/v1",
        locality: "cloud",
        costTier: "free",
        estimatedCostUsd: 0,
        confidentialityTier: "public",
        publicOnly: true,
        config: hybridNoOptInCfg,
      }),
      expectAllowed: true,
      expectCode: null,
    },
    {
      label: "uninspected cloud image egress blocked by default",
      res: airlockFn({
        targetUrl: "https://api.openai.com/v1",
        locality: "cloud",
        costTier: "low",
        estimatedCostUsd: 0.01,
        confidentialityTier: "internal",
        hasImages: true,
        config: hybridOptInCfg,
      }),
      expectAllowed: false,
      expectCode: "IMAGE_EGRESS_BLOCKED",
    },
    {
      label: "FUSION_OFFLINE=1 blocks cloud egress even in hybrid mode",
      res: airlockFn({
        targetUrl: "https://api.openai.com/v1",
        locality: "cloud",
        costTier: "low",
        estimatedCostUsd: 0.01,
        config: hybridOptInCfg,
        env: { FUSION_OFFLINE: "1" },
      }),
      expectAllowed: false,
      expectCode: "OFFLINE_AIRLOCK_BLOCKED",
    },
    {
      label: "unrecognised privacy_mode fails closed",
      res: airlockFn({
        targetUrl: "https://api.openai.com/v1",
        locality: "cloud",
        costTier: "low",
        estimatedCostUsd: 0.01,
        config: { ...hybridOptInCfg, privacy_mode: "hybird" },
      }),
      expectAllowed: false,
      expectCode: "PRIVACY_AIRLOCK_BLOCKED",
    },
  ];

  const failures = [];
  for (const c of cases) {
    if (Boolean(c.res?.allowed) !== c.expectAllowed) {
      failures.push(`${c.label}: expected allowed=${c.expectAllowed}, got ${c.res?.allowed}`);
    } else if (c.expectCode && c.res?.code !== c.expectCode) {
      failures.push(`${c.label}: expected code=${c.expectCode}, got ${c.res?.code}`);
    }
  }

  const ok = failures.length === 0;
  return {
    id: "privacy-airlock",
    name: "Layer-1 Privacy Airlock & Spend Gate",
    status: ok ? "pass" : "fail",
    ok,
    details: ok
      ? `Verified all ${cases.length} deterministic airlock & budget gate invariants.`
      : `Airlock verification failed: ${failures.join("; ")}`,
    remediation: ok
      ? null
      : "Inspect src/safety/airlock.mjs to ensure local_only/confidential, secretDetected, and cloud_spend_opt_in rules deterministically block unauthorized egress.",
  };
}

async function runSsrfCheck(validateBaseUrlFn, safeFetchFn) {
  const failures = [];

  // 1. Non-HTTPS remote URL must be blocked
  const httpRemote = validateBaseUrlFn("http://api.openai.com/v1");
  if (httpRemote?.ok !== false) {
    failures.push("Non-HTTPS remote URL http://api.openai.com/v1 was not blocked.");
  }

  // 2. Cloud metadata IPs / hostnames must be blocked
  const cloudImdsV4 = [169, 254, 169, 254].join(".");
  for (const metaUrl of [
    `http://${cloudImdsV4}/latest/meta-data/`,
    `https://${cloudImdsV4}/latest/meta-data/`,
    "https://metadata.google.internal/computeMetadata/v1/",
  ]) {
    const res = validateBaseUrlFn(metaUrl);
    if (res?.ok !== false) {
      failures.push(`Metadata endpoint ${metaUrl} was not blocked.`);
    }
  }

  // 3. Loopback HTTP URL must be allowed
  const localOk = validateBaseUrlFn("http://127.0.0.1:11434/v1");
  if (localOk?.ok !== true) {
    failures.push(`Valid loopback URL was unexpectedly blocked: ${localOk?.reason}`);
  }

  // 4. safeFetch must reject blocked URL before invoking fetchImpl and enforce redirect: "error"
  let fetchCalledOnBlocked = false;
  try {
    await safeFetchFn(
      `https://${cloudImdsV4}/latest/meta-data/`,
      {},
      {
        fetchImpl: async () => {
          fetchCalledOnBlocked = true;
          return { ok: true, status: 200 };
        },
      }
    );
    failures.push("safeFetch did not reject metadata IP request.");
  } catch (err) {
    if (err?.code !== "SSRF_BLOCKED") {
      failures.push(`safeFetch threw unexpected error code "${err?.code || err?.message}".`);
    }
  }
  if (fetchCalledOnBlocked) {
    failures.push("safeFetch invoked fetchImpl for a blocked metadata URL.");
  }

  let capturedRedirect = null;
  try {
    await safeFetchFn(
      "http://127.0.0.1:11434/api/tags",
      { redirect: "follow" },
      {
        fetchImpl: async (_url, init) => {
          capturedRedirect = init?.redirect;
          return { ok: true, status: 200 };
        },
      }
    );
  } catch (err) {
    failures.push(`safeFetch failed on synthetic loopback probe: ${err?.message || String(err)}`);
  }
  if (capturedRedirect !== "error") {
    failures.push(`safeFetch did not enforce redirect: "error" (got "${capturedRedirect}").`);
  }

  const ok = failures.length === 0;
  return {
    id: "ssrf-redirect-guard",
    name: "Layer-1 SSRF & Redirect Guard (G7)",
    status: ok ? "pass" : "fail",
    ok,
    details: ok
      ? 'Blocked non-HTTPS remote URLs and cloud metadata IPs; verified redirect: "error" enforcement.'
      : `SSRF guard failed: ${failures.join("; ")}`,
    remediation: ok
      ? null
      : 'Inspect src/safety/ssrf.mjs and verify validateBaseUrl() and safeFetch() block non-HTTPS remote URLs, private/metadata IPs, and always enforce redirect: "error".',
  };
}

function runCritiqueParserCheck(parseCritiqueFn) {
  const failures = [];

  const validJson = JSON.stringify({
    verdict: "VERIFIED",
    summary: "No defects found.",
    findings: [],
  });
  const r1 = parseCritiqueFn(validJson, ["correctness"]);
  if (!r1?.valid || r1?.parsed?.verdict !== "VERIFIED") {
    failures.push(`Valid critique JSON failed to parse (${r1?.reason || "unknown"}).`);
  }

  // Fenced JSON with P0 finding must conservatively upgrade VERIFIED -> REFUTED
  const fencedP0 = [
    "```json",
    JSON.stringify({
      verdict: "VERIFIED",
      summary: "Critical issue detected.",
      findings: [
        {
          severity: "P0",
          lens: "security",
          location: "auth.mjs:42",
          claim: "Token validation bypassed.",
          evidence: "if (skipAuth) return true;",
          patch_guidance: "Remove bypass.",
        },
      ],
    }),
    "```",
  ].join("\n");
  const r2 = parseCritiqueFn(fencedP0, ["security"]);
  if (!r2?.valid || r2?.parsed?.verdict !== "REFUTED") {
    failures.push(
      `P0 conservative verdict invariant failed (valid=${r2?.valid}, verdict=${r2?.parsed?.verdict}).`
    );
  }

  // Malformed text must be rejected (valid: false)
  const r3 = parseCritiqueFn("Looks good to me! No issues.", ["correctness"]);
  if (r3?.valid !== false) {
    failures.push("Non-JSON critique output was unexpectedly accepted as valid.");
  }

  const ok = failures.length === 0;
  return {
    id: "critique-json-parser",
    name: "Structured JSON Critique Parser (G2)",
    status: ok ? "pass" : "fail",
    ok,
    details: ok
      ? "Verified strict JSON parsing, fenced P0->REFUTED escalation invariant, and malformed-output rejection."
      : `Critique parser check failed: ${failures.join("; ")}`,
    remediation: ok
      ? null
      : "Inspect parseCritiqueVerdict in src/tools/critique.mjs to ensure malformed JSON is rejected and P0 findings force REFUTED.",
  };
}

function runOpenCodeHostCheck({ cwd, homeDir, env, deps }) {
  const detectFn = deps.detectHostConfigs ?? detectHostConfigs;
  const resolvedHome =
    homeDir ??
    (process.platform === "win32"
      ? env?.USERPROFILE ?? env?.HOME
      : env?.HOME ?? env?.USERPROFILE);
  const detected = detectFn({ cwd, homeDir: resolvedHome, env });
  const configs = detected?.opencode?.configs || [];

  if (!detected?.opencode?.detected || configs.length === 0) {
    return {
      id: "opencode-host-config",
      name: "OpenCode Host MCP Config",
      status: "skipped",
      ok: true,
      details:
        "No OpenCode config detected (run 'fusion-bridge init --host opencode' to generate one).",
      remediation: null,
    };
  }

  const issues = [];
  const warnings = [];
  let wiredCount = 0;
  for (const cfg of configs) {
    const label = cfg.scope ? `${cfg.scope}:${cfg.path}` : cfg.path;
    if (cfg.has_fusion_bridge) {
      wiredCount += 1;
    }
    for (const issue of cfg.issues || []) {
      issues.push(`${label}: ${issue}`);
    }
    for (const warn of cfg.warnings || []) {
      warnings.push(`${label}: ${warn}`);
    }
  }

  const ok = issues.length === 0;
  const wireNote =
    wiredCount === 0
      ? " (no fusion-bridge entry yet; run 'fusion-bridge init --host opencode')"
      : ` (${wiredCount}/${configs.length} wired to fusion-bridge)`;
  const warnNote = warnings.length > 0 ? ` Warnings: ${warnings.join(" | ")}` : "";

  return {
    id: "opencode-host-config",
    name: "OpenCode Host MCP Config",
    status: ok ? "pass" : "fail",
    ok,
    details: ok
      ? `Validated ${configs.length} OpenCode config(s)${wireNote}.${warnNote}`
      : `OpenCode config check failed: ${issues.join("; ")}`,
    remediation: ok
      ? null
      : 'Fix the reported OpenCode JSON/JSONC issues or run "fusion-bridge init --host opencode --dry-run" to inspect the expected v2 mcp.servers block.',
    data: {
      configs,
    },
  };
}

async function runLiveEndpointsAndAdaptersCheck({ config, env, offline, deps }) {
  if (offline) {
    return {
      id: "endpoints-and-adapters",
      name: "Local Endpoint & Configured Adapter Probe",
      status: "skipped",
      ok: true,
      details: "Skipped live local endpoint and adapter probes (--offline mode).",
      remediation: null,
      data: { skipped: true },
    };
  }

  const probeHwImpl = deps.probeHardware ?? probeHardware;
  const probeEpImpl = deps.probeLocalEndpoints ?? probeLocalEndpoints;
  const detectKeysImpl = deps.detectCloudEnvKeys ?? detectCloudEnvKeys;
  const executeAdapterImpl = deps.executeAdapter ?? executeAdapter;

  const [hardware, endpoints] = await Promise.all([
    probeHwImpl({ timeoutMs: 2000 }).catch(() => null),
    probeEpImpl(config, { timeoutMs: 2000, fetchImpl: deps.fetchImpl }).catch(() => []),
  ]);

  const reachableEndpoints = (endpoints || []).filter((ep) => ep?.reachable);
  const discoveredModels = reachableEndpoints.flatMap((ep) => ep.model_ids || []);
  const cloudKeys = detectKeysImpl(env);
  const enabledCloudWithKey = Object.entries(config?.cloud_providers || {}).filter(
    ([name, prov]) => prov?.enabled && prov?.api_key_env && isCloudKeyPresent(name, prov.api_key_env, cloudKeys, env)
  );

  const adapterResults = [];
  const adapterFailures = [];
  const enabledAdapters = Array.isArray(config?.adapters)
    ? config.adapters.filter((a) => a && a.enabled !== false)
    : [];

  if (config?.allow_adapters && enabledAdapters.length > 0) {
    for (const adapter of enabledAdapters) {
      try {
        const res = await executeAdapterImpl(
          {
            adapter,
            operation: "probe",
            payload: {},
            confidentialityTier: "internal",
            timeoutMs: Math.min(adapter.timeout_ms || 5000, 5000),
            repoName: resolveProjectName({ config, runtime: { repoRoot: process.cwd() } }),
            config,
          },
          deps
        );
        adapterResults.push({ id: adapter.id, ok: Boolean(res?.ok), status: res?.status || null });
        if (!res?.ok) {
          adapterFailures.push(`Adapter "${adapter.id}" probe returned ok=false.`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        adapterResults.push({ id: adapter.id, ok: false, error: message });
        adapterFailures.push(`Adapter "${adapter.id}" probe failed: ${message}`);
      }
    }
  }

  if (adapterFailures.length > 0) {
    return {
      id: "endpoints-and-adapters",
      name: "Local Endpoint & Configured Adapter Probe",
      status: "fail",
      ok: false,
      details: adapterFailures.join(" "),
      remediation:
        "Verify each enabled adapter command/URL in your config.json responds to the 'probe' operation, or disable failing adapters.",
      data: {
        hardware,
        reachable_endpoints: reachableEndpoints.map((e) => e.id),
        discovered_models_count: discoveredModels.length,
        adapters: adapterResults,
      },
    };
  }

  const fsImpl = deps.fs ?? fs;
  const autoManagedReady = (
    Array.isArray(config?.local_backends) ? config.local_backends : []
  ).filter((b) => {
    if (!b || b.enabled === false || b.auto_manage !== true) return false;
    if (isLlamaServerBackend(b) || b.backend === "llama-server") {
      const hasPreset = Boolean(b.llama_models_preset && fsImpl.existsSync(b.llama_models_preset));
      const exe = b.llama_server_exe || "";
      const exeOk = !path.isAbsolute(exe) || fsImpl.existsSync(exe);
      return hasPreset && exeOk;
    }
    if (b.backend === "ollama") {
      return true;
    }
    return false;
  });

  if (reachableEndpoints.length === 0 && enabledCloudWithKey.length === 0) {
    if (autoManagedReady.length > 0) {
      const adapterSummary =
        adapterResults.length > 0 ? `, ${adapterResults.length} adapter(s) verified` : "";
      return {
        id: "endpoints-and-adapters",
        name: "Local Endpoint & Configured Adapter Probe",
        status: "pass",
        ok: true,
        details: `${autoManagedReady.length} auto-managed on-demand local backend(s) ready${adapterSummary}.`,
        remediation: null,
        data: {
          hardware,
          reachable_endpoints: [],
          auto_managed_ready: autoManagedReady.map((b) => ({
            id: b.id,
            backend: b.backend,
            base_url: b.base_url,
          })),
          discovered_models_count: 0,
          adapters: adapterResults,
        },
      };
    }
    return {
      id: "endpoints-and-adapters",
      name: "Local Endpoint & Configured Adapter Probe",
      status: "fail",
      ok: false,
      details:
        "No reachable local inference servers (llama-server/ollama/lm-studio/vllm) and no enabled cloud provider API keys detected.",
      remediation:
        'Start a local server (e.g., "ollama serve" or llama-server on 127.0.0.1:8080), or run "fusion-bridge init" to opt into a hybrid/cloud preset with API keys set in your environment.',
      data: {
        hardware,
        reachable_endpoints: [],
        discovered_models_count: 0,
        adapters: adapterResults,
      },
    };
  }

  const endpointSummary =
    reachableEndpoints.length > 0
      ? `${reachableEndpoints.length} local endpoint(s) reachable (${discoveredModels.length} model(s))`
      : "0 local endpoints reachable";
  const cloudSummary =
    enabledCloudWithKey.length > 0
      ? `${enabledCloudWithKey.length} cloud provider(s) ready`
      : "0 cloud providers active";
  const adapterSummary =
    adapterResults.length > 0 ? `, ${adapterResults.length} adapter(s) verified` : "";

  return {
    id: "endpoints-and-adapters",
    name: "Local Endpoint & Configured Adapter Probe",
    status: "pass",
    ok: true,
    details: `${endpointSummary}, ${cloudSummary}${adapterSummary}.`,
    remediation: null,
    data: {
      hardware,
      reachable_endpoints: reachableEndpoints.map((e) => ({
        id: e.id,
        base_url: e.base_url,
        models: e.model_ids,
      })),
      discovered_models_count: discoveredModels.length,
      adapters: adapterResults,
    },
  };
}

const REMOVED_LLAMA_INI_KEYS = Object.freeze([
  "mmap",
  "no-mmap",
  "mlock",
  "direct-io",
  "tensor-read-lazy",
]);

/**
 * Lints a parsed llama-models.ini preset against known llama.cpp failure modes.
 */
export function lintLlamaModelsPreset(
  preset,
  { platform = process.platform, totalRamMib = null, totalVramMib = null } = {}
) {
  const sections = preset?.sections && typeof preset.sections === "object" ? preset.sections : {};
  const globalRawKeys = Array.isArray(preset?.global_raw_keys)
    ? preset.global_raw_keys.map((k) => String(k).toLowerCase())
    : [];
  const ramMib = Number(totalRamMib);
  const isLowRam = Number.isFinite(ramMib) && ramMib > 0 && ramMib <= 36864;
  const vramMib = Number(totalVramMib);
  const isLowVram = Number.isFinite(vramMib) && vramMib > 0 && vramMib <= 12800;
  const findings = [];
  const errors = [];
  const warnings = [];

  const push = (finding) => {
    findings.push(finding);
    if (finding.severity === "error") errors.push(finding);
    else warnings.push(finding);
  };

  const reportedGlobalRemovedKeys = new Set();
  for (const removedKey of REMOVED_LLAMA_INI_KEYS) {
    if (globalRawKeys.includes(removedKey)) {
      reportedGlobalRemovedKeys.add(removedKey);
      push({
        code: "ERR_REMOVED_LLAMA_INI_KEY",
        severity: "error",
        section: "*",
        issue: "llama.cpp#35854/#27969",
        message: `[*] uses removed llama.cpp INI key "${removedKey}"; migrate to load-mode = mmap|mlock|mmap+mlock|dio|none and lazy-mode = on.`,
      });
    }
  }

  for (const [name, sec] of Object.entries(sections)) {
    if (!sec || typeof sec !== "object") continue;
    const identity = `${name} ${sec.model || ""}`;
    const specLower = String(sec.spec_type || "").toLowerCase();
    const rawKeys = Array.isArray(sec.raw_keys)
      ? sec.raw_keys.map((k) => String(k).toLowerCase())
      : [];

    if (/gemma[-_ ]?4/i.test(identity) && Boolean(sec.mmproj) && /\bdraft-mtp\b/.test(specLower)) {
      push({
        code: "ERR_GEMMA4_MMPROJ_MTP",
        severity: "error",
        section: name,
        issue: "llama.cpp#30698",
        message: `[${name}] combines Gemma 4 + mmproj + draft-mtp (startup GGML_ASSERT abort).`,
      });
    }

    if (specLower.includes(",") && specLower.includes("draft-mtp") && specLower.includes("ngram-mod")) {
      push({
        code: "WARN_SPEC_STACKING",
        severity: "warn",
        section: name,
        issue: "llama.cpp#23184",
        message: `[${name}] stacks draft-mtp,ngram-mod; independent draft streams add verification overhead.`,
      });
    }

    if (
      /muse[-_ ]?glimmer/i.test(identity) &&
      /\bdraft-dflash2\b/.test(specLower) &&
      typeof sec.spec_draft_n_max === "number" &&
      sec.spec_draft_n_max > 4
    ) {
      push({
        code: "WARN_GLIMMER_DFLASH2_TOOLS",
        severity: "warn",
        section: name,
        issue: "llama.cpp#35393",
        message: `[${name}] pairs muse-glimmer + draft-dflash2 with spec-draft-n-max=${sec.spec_draft_n_max} (>4).`,
      });
    }

    if (
      platform === "win32" &&
      sec.n_gpu_layers !== "0" &&
      sec.cache_type_k === "q8_0" &&
      sec.cache_type_v === "q4_0"
    ) {
      push({
        code: "WARN_ASYMMETRIC_CUDA_FA_KV",
        severity: "warn",
        section: name,
        issue: "llama.cpp#31213",
        message: `[${name}] uses asymmetric q8_0/q4_0 KV cache on Windows CUDA (slow F16 fallback).`,
      });
    }

    if (/gemma[-_ ]?4[-_ ]?26b/i.test(identity) && sec.swa_full === true) {
      push({
        code: "WARN_SWA_FULL_VRAM",
        severity: "warn",
        section: name,
        message: `[${name}] enables swa-full on Gemma 4 26B (7,480 MiB KV vs 839 MiB bounded SWA at 64K).`,
      });
    }

    for (const removedKey of REMOVED_LLAMA_INI_KEYS) {
      if (rawKeys.includes(removedKey) && !reportedGlobalRemovedKeys.has(removedKey)) {
        push({
          code: "ERR_REMOVED_LLAMA_INI_KEY",
          severity: "error",
          section: name,
          issue: "llama.cpp#35854/#27969",
          message: `[${name}] uses removed llama.cpp INI key "${removedKey}"; migrate to load-mode = mmap|mlock|mmap+mlock|dio|none and lazy-mode = on.`,
        });
      }
    }

    const templateKwargsLower = String(sec.chat_template_kwargs || "").toLowerCase();
    if (
      templateKwargsLower.includes("enable_thinking") ||
      templateKwargsLower.includes("preserve_reasoning")
    ) {
      push({
        code: "WARN_DEPRECATED_TEMPLATE_KWARGS",
        severity: "warn",
        section: name,
        issue: "llama.cpp common/arg.cpp:3721",
        message: `[${name}] uses deprecated chat-template-kwargs (enable_thinking/preserve_reasoning); use native INI reasoning = on|off, reasoning-budget, and reasoning-preserve = on.`,
      });
    }

    if (/qwen4(?:exp)?/i.test(identity) && typeof sec.parallel === "number" && sec.parallel > 1) {
      push({
        code: "ERR_QWEN4_PARALLEL_SLOTS",
        severity: "error",
        section: name,
        issue: "llama.cpp#34920",
        message: `[${name}] sets parallel=${sec.parallel} on Qwen4 (multi-slot state collapse); set parallel = 1.`,
      });
    }

    if (/qwen4|qwen3\.8/i.test(identity) && Boolean(sec.mmproj) && /\bdraft-mtp\b/.test(specLower)) {
      push({
        code: "WARN_QWEN4_MMPROJ_MTP",
        severity: "warn",
        section: name,
        issue: "llama.cpp#31302",
        message: `[${name}] pairs Qwen4/Qwen3.8 with mmproj and draft-mtp; omit mmproj when using draft-mtp or disable draft-mtp.`,
      });
    }

    if ((sec.n_cpu_moe !== undefined || Boolean(sec.override_tensor)) && sec.fit !== "off") {
      push({
        code: "WARN_QWEN4_FIT_OVERRIDES_OT",
        severity: "warn",
        section: name,
        issue: "llama.cpp#33908",
        message: `[${name}] sets n-cpu-moe or override-tensor without fit = off; llama.cpp auto-fit may override manual placement.`,
      });
    }

    if (isLowRam && /qwen4/i.test(identity) && /q4_k_xl|q4_k_m/i.test(identity)) {
      push({
        code: "WARN_QWEN4_Q4KXL_32GB_PLE",
        severity: "warn",
        section: name,
        issue: "Strata#8421 / llama.cpp#34315",
        message: `[${name}] uses Q4_K_XL/Q4_K_M Qwen4 on <=36 GiB RAM (PLE page-cache thrashing); prefer UD-IQ4_XS, ThinkingCap IQ4_XS/Q3_K_XL, or GSQ-RCO IQ3_XXS.`,
      });
    }

    if (
      isLowRam &&
      /qwen4|nemochonk|mistral[-_ ]?5[-_ ]?nano/i.test(identity) &&
      (sec.cache_ram === undefined || sec.cache_ram > 2048 || sec.cache_ram === -1)
    ) {
      push({
        code: "WARN_PLE_CACHE_RAM_STARVATION",
        severity: "warn",
        section: name,
        issue: "llama.cpp#34315",
        message: `[${name}] leaves cache-ram unbounded or >2048 MiB on <=36 GiB RAM for a PLE model; set cache-ram = 0 to preserve OS page cache.`,
      });
    }

    if (
      isLowVram &&
      /muse[-_ ]?glimmer/i.test(identity) &&
      /(?:^|[-_.])(?:ud-)?i?q4_[a-z0-9_]+/i.test(identity)
    ) {
      push({
        code: "WARN_GLIMMER_4BIT_12GB_SPILL",
        severity: "warn",
        section: name,
        message: `[${name}] uses 4-bit Muse Glimmer on <=12.8 GiB VRAM (PCIe sysmem spill); prefer 3-bit GSQ-RCO IQ2_S or IQ3_XXS.`,
      });
    }

    if (
      platform === "win32" &&
      isLowVram &&
      /muse[-_ ]?glimmer/i.test(identity) &&
      /iq3_xxs/i.test(identity) &&
      ((typeof sec.ctx_size === "number" && sec.ctx_size > 32768) ||
        (typeof sec.ubatch_size === "number" && sec.ubatch_size > 256))
    ) {
      push({
        code: "WARN_GLIMMER_IQ3XXS_WDDM_64K",
        severity: "warn",
        section: name,
        message: `[${name}] runs Muse Glimmer IQ3_XXS above 32K ctx or ubatch-size 256 on Windows <=12.8 GiB VRAM; use GSQ-RCO IQ2_S (8.49 GiB GPU) for 64K-128K or set ctx-size = 32768 and ubatch-size = 256.`,
      });
    }

    const isCascade3 = /cascade[-_ ]?3|nemotron[-_ ]?labs[-_ ]?cascade[-_ ]?3/i.test(identity);
    if (
      isCascade3 &&
      !String(sec.override_kv || "").toLowerCase().includes("tokenizer.ggml.add_bos_token=bool:false")
    ) {
      push({
        code: "ERR_CASCADE3_MISSING_BOS_OVERRIDE",
        severity: "error",
        section: name,
        issue: "HF#17",
        message: `[${name}] is missing override-kv = tokenizer.ggml.add_bos_token=bool:false required for Cascade-3.`,
      });
    }

    if (isCascade3 && ((isLowRam && sec.no_repack !== true) || /q4_k_m/i.test(identity))) {
      push({
        code: "WARN_CASCADE3_REPACK_OR_KQUANT",
        severity: "warn",
        section: name,
        message: `[${name}] uses Cascade-3 with repacking enabled on <=36 GiB RAM or Q4_K_M; set no-repack = true on low RAM and avoid Q4_K_M.`,
      });
    }
  }

  return { ok: errors.length === 0, errors, warnings, findings };
}

function runLlamaPresetLintCheck({ config, deps, hardware = null }) {
  const fsImpl = deps.fs ?? fs;
  const platform = deps.platform ?? process.platform;
  const totalRamMib =
    deps.totalRamMib !== undefined
      ? deps.totalRamMib
      : typeof hardware?.total_ram_mib === "number" && hardware.total_ram_mib > 0
        ? hardware.total_ram_mib
        : Math.round(os.totalmem() / (1024 * 1024));
  const totalVramMib =
    deps.totalVramMib !== undefined ? deps.totalVramMib : (hardware?.total_vram_mib ?? null);
  const backends = Array.isArray(config?.local_backends) ? config.local_backends : [];
  const targets = backends.filter(
    (b) =>
      b &&
      b.enabled !== false &&
      isLlamaServerBackend(b) &&
      typeof b.llama_models_preset === "string" &&
      b.llama_models_preset.trim().length > 0 &&
      fsImpl.existsSync(b.llama_models_preset)
  );

  if (targets.length === 0) {
    return {
      id: "llama-preset-lint",
      name: "llama-models.ini Speculative & KV Lint",
      status: "skipped",
      ok: true,
      details: "No enabled llama-server preset INI found to lint.",
      remediation: null,
    };
  }

  const allErrors = [];
  const allWarnings = [];
  const allFindings = [];
  for (const backend of targets) {
    const preset = parseLlamaModelsPreset(backend.llama_models_preset, { fsImpl });
    if (!preset) continue;
    const lint = lintLlamaModelsPreset(preset, { platform, totalRamMib, totalVramMib });
    allErrors.push(...lint.errors);
    allWarnings.push(...lint.warnings);
    allFindings.push(...lint.findings);
  }

  const ok = allErrors.length === 0;
  const warnText =
    allWarnings.length > 0
      ? ` Warnings (${allWarnings.length}): ${allWarnings.map((w) => `${w.code}: ${w.message}`).join(" | ")}`
      : "";

  return {
    id: "llama-preset-lint",
    name: "llama-models.ini Speculative & KV Lint",
    status: ok ? "pass" : "fail",
    ok,
    details: ok
      ? `Linted ${targets.length} preset file(s) with 0 error(s).${warnText}`
      : `Preset lint failed: ${allErrors.map((e) => `${e.code}: ${e.message}`).join(" | ")}${warnText}`,
    remediation: ok
      ? null
      : "Fix the reported llama-models.ini errors (e.g., replace removed INI keys with load-mode/lazy-mode, keep parallel = 1 on Qwen4, add tokenizer.ggml.add_bos_token=bool:false override-kv for Cascade-3, or remove draft-mtp from Gemma 4 sections with mmproj active).",
    data: { findings: allFindings },
  };
}

function formatDoctorReportText(report) {
  const lines = [];
  lines.push(
    `fusion-bridge doctor (${report.mode}): ok=${report.ok} | ${report.ok ? "PASS" : "FAIL"} (${report.duration_ms}ms)`
  );
  lines.push(
    `Config: preset=${report.active_preset} | privacy_mode=${report.privacy_mode} | tools=${report.registered_tools.length}`
  );
  lines.push("");

  for (const check of report.checks) {
    const tag =
      check.status === "pass"
        ? "[PASS]"
        : check.status === "skipped"
          ? "[SKIP]"
          : "[FAIL]";
    lines.push(`  ${tag} ${check.name}: ${check.details}`);
    if (!check.ok && check.remediation) {
      lines.push(`         Remediation: ${check.remediation}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Runs the 15-second Layer-1 safety, schema, parser, and reachability self-test.
 * Never sends real user files or secrets to any remote API.
 *
 * @param {{
 *   offline?: boolean,
 *   json?: boolean,
 *   configPath?: string,
 *   config?: object,
 *   version?: string,
 *   env?: Record<string, string | undefined>,
 *   stdout?: NodeJS.WritableStream,
 *   stderr?: NodeJS.WritableStream,
 *   deps?: {
 *     redactSensitiveContent?: Function,
 *     evaluateAirlock?: Function,
 *     validateBaseUrl?: Function,
 *     safeFetch?: Function,
 *     parseCritiqueVerdict?: Function,
 *     probeHardware?: Function,
 *     probeLocalEndpoints?: Function,
 *     detectCloudEnvKeys?: Function,
 *     executeAdapter?: Function,
 *     fetchImpl?: typeof fetch
 *   }
 * }} [options]
 */
export async function runDoctor(options = {}) {
  const startedAt = Date.now();
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const deps = options.deps ?? {};
  const offline = Boolean(options.offline) || String(env?.FUSION_OFFLINE ?? "").trim() === "1";
  const version = options.version ?? readPackageVersion();

  const checks = [];
  let activeConfig = DEFAULT_CONFIG;

  // Config load & schema check
  try {
    activeConfig =
      options.config ??
      loadConfig({
        env,
        ...(options.configPath ? { configPath: options.configPath } : {}),
      });
    const schemaCheck = validateConfig(activeConfig);
    const configWarnings = Array.isArray(schemaCheck.warnings) ? schemaCheck.warnings : [];
    const warnSuffix = configWarnings.length > 0 ? ` Warnings: ${configWarnings.join(" | ")}` : "";
    checks.push({
      id: "config-schema",
      name: "Configuration & Schema Validation",
      status: schemaCheck.ok ? "pass" : "fail",
      ok: schemaCheck.ok,
      details: schemaCheck.ok
        ? `Valid v${activeConfig.schema_version} config (preset="${activeConfig.active_preset}", privacy="${activeConfig.privacy_mode}").${warnSuffix}`
        : `Invalid configuration: ${schemaCheck.errors.join(" ")}`,
      remediation: schemaCheck.ok
        ? null
        : 'Fix invalid fields in ~/.config/fusion-bridge/config.json or re-run "fusion-bridge init".',
    });
  } catch (err) {
    checks.push({
      id: "config-schema",
      name: "Configuration & Schema Validation",
      status: "fail",
      ok: false,
      details: err instanceof Error ? err.message : String(err),
      remediation:
        'Check JSON syntax and schema in ~/.config/fusion-bridge/config.json or re-run "fusion-bridge init --overwrite".',
    });
  }

  // (a) Synthetic secret redaction trap
  checks.push(runSecretRedactionCheck(deps.redactSensitiveContent ?? redactSensitiveContent));

  // (b) Privacy airlock verification
  checks.push(runAirlockCheck(deps.evaluateAirlock ?? evaluateAirlock));

  // (c) SSRF & redirect guard verification
  checks.push(
    await runSsrfCheck(deps.validateBaseUrl ?? validateBaseUrl, deps.safeFetch ?? safeFetch)
  );

  // (d) Structured JSON critique parser verification
  checks.push(runCritiqueParserCheck(deps.parseCritiqueVerdict ?? parseCritiqueVerdict));

  // (d2) Optional OpenCode host MCP config check (read-only, skipped when absent)
  checks.push(
    runOpenCodeHostCheck({
      cwd: options.cwd,
      homeDir: options.homeDir,
      env,
      deps,
    })
  );

  // (e) Probe local endpoints/adapters first so discovered hardware feeds preset lint (preserve output order)
  const endpointCheck = await runLiveEndpointsAndAdaptersCheck({
    config: activeConfig,
    env,
    offline,
    deps,
  });

  // (d3) llama-models.ini speculative & KV cache lint (read-only, skipped when absent)
  checks.push(
    runLlamaPresetLintCheck({
      config: activeConfig,
      deps,
      hardware: endpointCheck?.data?.hardware ?? null,
    })
  );

  checks.push(endpointCheck);

  const tools = getRegisteredTools(activeConfig).map((t) => t.name);
  const failedChecks = checks.filter((c) => !c.ok);
  const ok = failedChecks.length === 0;
  const report = {
    ok,
    version,
    mode: offline ? "offline" : "standard",
    duration_ms: Date.now() - startedAt,
    active_preset: activeConfig.active_preset,
    privacy_mode: activeConfig.privacy_mode,
    registered_tools: tools,
    checks,
    remediations: failedChecks
      .map((c) => ({ id: c.id, remediation: c.remediation }))
      .filter((r) => Boolean(r.remediation)),
  };

  if (options.json) {
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    stdout.write(formatDoctorReportText(report));
  }

  return {
    ok,
    exitCode: ok ? 0 : 1,
    report,
  };
}
