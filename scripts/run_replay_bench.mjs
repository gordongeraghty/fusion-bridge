import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLedger } from "../src/observability/ledger.mjs";
import { packRequestContext } from "../src/router/pack.mjs";

function buildReplayPayload({ content = "", context = "", task = "", lenses = [] } = {}) {
  const packedStatic = packRequestContext({ task: "", content, context, maxChars: 48000 });
  const prefixParts = [];
  if (packedStatic.content) prefixParts.push(`## Content\n${packedStatic.content}`);
  if (packedStatic.context) prefixParts.push(`## Context\n${packedStatic.context}`);
  const prefix = prefixParts.join("\n\n");
  const tailParts = [];
  if (task) tailParts.push(`## Task\n${String(task)}`);
  if (Array.isArray(lenses) && lenses.length > 0) tailParts.push(`## Lenses\n${lenses.join(", ")}`);
  const tail = tailParts.join("\n\n");
  return {
    prefix,
    tail,
    prompt: [prefix, tail].filter(Boolean).join("\n\n"),
    packed: packedStatic.packed,
    keptFiles: packedStatic.keptFiles,
    droppedFiles: packedStatic.droppedFiles,
    originalChars: String(content ?? "").length + String(context ?? "").length + tail.length,
    packedChars: prefix.length + tail.length,
  };
}

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const FRONTIER_BASELINE_COST_PER_CALL_USD = 0.03;
const FRONTIER_INPUT_USD_PER_M = 3.0;
const FRONTIER_OUTPUT_USD_PER_M = 15.0;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeModel(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function estimateTokenFloorSavingsUsd(promptTokens, completionTokens) {
  if (promptTokens > 0 || completionTokens > 0) {
    const cost =
      (promptTokens / 1_000_000) * FRONTIER_INPUT_USD_PER_M +
      (completionTokens / 1_000_000) * FRONTIER_OUTPUT_USD_PER_M;
    return Number(cost.toFixed(6));
  }
  return FRONTIER_BASELINE_COST_PER_CALL_USD;
}

function checkMaxCostCap(value, label, errors) {
  if (value === undefined || value === null) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    errors.push(`${label} must be a non-negative finite number.`);
    return;
  }
  if (value > 0) {
    errors.push(`${label} (${value}) exceeds default local-only cap of 0.0.`);
  }
}

function parseScorerLabels(scorer, errors) {
  const labels = scorer?.labels;
  if (!Array.isArray(labels) || labels.length < 2) {
    errors.push("suite.scorer.labels must be an array with at least 2 discrete classification labels.");
    return null;
  }

  const hasObjects = labels.some((entry) => isPlainObject(entry));
  const hasStrings = labels.some((entry) => typeof entry === "string");
  if (hasObjects && hasStrings) {
    errors.push("suite.scorer.labels must use either all strings or all { label, score } objects.");
    return null;
  }

  const seenNames = new Set();

  if (hasObjects) {
    const normalized = [];
    for (let i = 0; i < labels.length; i += 1) {
      const entry = labels[i];
      if (!isPlainObject(entry)) {
        errors.push(`suite.scorer.labels[${i}] must be a { label, score } object.`);
        return null;
      }
      if (!isNonEmptyString(entry.label)) {
        errors.push(`suite.scorer.labels[${i}].label must be a non-empty string.`);
        return null;
      }
      if (typeof entry.score !== "number" || !Number.isFinite(entry.score)) {
        errors.push(`suite.scorer.labels[${i}].score must be a finite number.`);
        return null;
      }
      const key = entry.label.trim().toLowerCase();
      if (seenNames.has(key)) {
        errors.push(`suite.scorer.labels contains duplicate label "${entry.label.trim()}".`);
        return null;
      }
      seenNames.add(key);
      normalized.push({ label: entry.label.trim(), score: entry.score });
    }

    const passingScore = scorer.passing_score;
    if (typeof passingScore !== "number" || !Number.isFinite(passingScore)) {
      errors.push("suite.scorer.passing_score must be a finite number when labels are { label, score } objects.");
      return null;
    }
    const scores = normalized.map((l) => l.score);
    const minScore = Math.min(...scores);
    const maxScore = Math.max(...scores);
    const hasBelow = scores.some((s) => s < passingScore);
    const hasAtOrAbove = scores.some((s) => s >= passingScore);
    if (!(passingScore > minScore && passingScore < maxScore) || !hasBelow || !hasAtOrAbove) {
      errors.push(
        `suite.scorer.passing_score (${passingScore}) must sit strictly between min (${minScore}) and max (${maxScore}) label scores.`
      );
      return null;
    }
    return { kind: "object", labels: normalized, passingScore };
  }

  const normalized = [];
  for (let i = 0; i < labels.length; i += 1) {
    const entry = labels[i];
    if (!isNonEmptyString(entry)) {
      errors.push(`suite.scorer.labels[${i}] must be a non-empty string.`);
      return null;
    }
    const trimmed = entry.trim();
    const key = trimmed.toLowerCase();
    if (seenNames.has(key)) {
      errors.push(`suite.scorer.labels contains duplicate label "${trimmed}".`);
      return null;
    }
    seenNames.add(key);
    normalized.push(trimmed);
  }

  const passing = scorer.passing_score;
  let passingIndex = -1;
  if (typeof passing === "number" && Number.isInteger(passing)) {
    passingIndex = passing;
  } else if (isNonEmptyString(passing)) {
    const target = passing.trim().toLowerCase();
    passingIndex = normalized.findIndex((label) => label.toLowerCase() === target);
  } else {
    errors.push("suite.scorer.passing_score must match a label name or integer index for string labels.");
    return null;
  }

  if (passingIndex <= 0 || passingIndex >= normalized.length) {
    errors.push(
      `suite.scorer.passing_score (${String(passing)}) must leave at least 1 failing label below and 1 passing label at/above.`
    );
    return null;
  }

  return { kind: "string", labels: normalized, passingIndex };
}

/**
 * Validates an Open Factory Spec v0.2.0-style replay benchmark suite and task map.
 */
export function validateReplaySuite(suite, tasksById) {
  const errors = [];

  if (!isPlainObject(suite)) {
    return { ok: false, errors: ["suite must be a plain object."] };
  }
  if (!isPlainObject(tasksById)) {
    return { ok: false, errors: ["tasksById must be a plain object."] };
  }

  if (!isNonEmptyString(suite.id)) {
    errors.push("suite.id must be a non-empty string.");
  }
  if (!isNonEmptyString(suite.name)) {
    errors.push("suite.name must be a non-empty string.");
  }

  checkMaxCostCap(suite.max_cost_usd, "suite.max_cost_usd", errors);

  // Tasks list and 1:1 parity check
  const seenTaskIds = new Set();
  const duplicateTaskIds = new Set();
  if (!Array.isArray(suite.tasks) || suite.tasks.length === 0) {
    errors.push("suite.tasks must be a non-empty array of task ID strings.");
  } else {
    for (let i = 0; i < suite.tasks.length; i += 1) {
      const taskId = suite.tasks[i];
      if (!isNonEmptyString(taskId)) {
        errors.push(`suite.tasks[${i}] must be a non-empty string.`);
        continue;
      }
      if (seenTaskIds.has(taskId)) {
        duplicateTaskIds.add(taskId);
      } else {
        seenTaskIds.add(taskId);
      }
    }
    for (const dupId of duplicateTaskIds) {
      errors.push(`suite.tasks contains duplicate task ID "${dupId}".`);
    }
    for (const taskId of seenTaskIds) {
      if (!Object.prototype.hasOwnProperty.call(tasksById, taskId)) {
        errors.push(`Missing task definition in tasksById for suite task "${taskId}".`);
      }
    }
  }

  for (const key of Object.keys(tasksById)) {
    if (!seenTaskIds.has(key)) {
      errors.push(`Extra unreferenced task "${key}" present in tasksById.`);
    }
  }

  // Per-task starting_repo_refs 40-char hex SHA validation
  for (const [taskId, task] of Object.entries(tasksById)) {
    if (!isPlainObject(task)) {
      errors.push(`Task "${taskId}" must be a plain object.`);
      continue;
    }
    if (!isPlainObject(task.starting_repo_refs) || Object.keys(task.starting_repo_refs).length === 0) {
      errors.push(`Task "${taskId}".starting_repo_refs must be a non-empty plain object.`);
      continue;
    }
    for (const [repoName, sha] of Object.entries(task.starting_repo_refs)) {
      if (typeof sha !== "string" || !COMMIT_SHA_RE.test(sha)) {
        errors.push(
          `Task "${taskId}".starting_repo_refs["${repoName}"] must be a 40-character hex commit SHA (got ${JSON.stringify(sha)}).`
        );
      }
    }
  }

  // Worker defaults, scorer defaults, and isolation check
  const workerDefaults = suite.worker_defaults;
  const scorerDefaults = suite.scorer_defaults;
  let workerDefaultModel = "";
  let scorerDefaultModel = "";

  if (!isPlainObject(workerDefaults) || !isNonEmptyString(workerDefaults.model)) {
    errors.push("suite.worker_defaults must be an object with a non-empty model string.");
  } else {
    workerDefaultModel = normalizeModel(workerDefaults.model);
    checkMaxCostCap(workerDefaults.max_cost_usd, "suite.worker_defaults.max_cost_usd", errors);
  }

  if (!isPlainObject(scorerDefaults) || !isNonEmptyString(scorerDefaults.model)) {
    errors.push("suite.scorer_defaults must be an object with an explicitly specified non-empty model string.");
  } else {
    scorerDefaultModel = normalizeModel(scorerDefaults.model);
    checkMaxCostCap(scorerDefaults.max_cost_usd, "suite.scorer_defaults.max_cost_usd", errors);
  }

  if (scorerDefaults?.inherit_worker === true) {
    errors.push("suite.scorer_defaults must not inherit from worker_defaults.");
  }
  if (scorerDefaultModel && workerDefaultModel && scorerDefaultModel === workerDefaultModel) {
    errors.push(
      `suite.scorer_defaults.model ("${scorerDefaults.model}") must not match suite.worker_defaults.model ("${workerDefaults.model}").`
    );
  }

  // Configurations validation + scorer isolation against configuration worker models
  if (!Array.isArray(suite.configurations) || suite.configurations.length === 0) {
    errors.push("suite.configurations must be a non-empty array.");
  } else {
    for (let i = 0; i < suite.configurations.length; i += 1) {
      const cfg = suite.configurations[i];
      if (!isPlainObject(cfg)) {
        errors.push(`suite.configurations[${i}] must be a plain object.`);
        continue;
      }
      checkMaxCostCap(cfg.max_cost_usd, `suite.configurations[${i}].max_cost_usd`, errors);
      checkMaxCostCap(cfg.worker?.max_cost_usd, `suite.configurations[${i}].worker.max_cost_usd`, errors);

      if (scorerDefaultModel) {
        const directModel = normalizeModel(cfg.model);
        const nestedWorkerModel = normalizeModel(cfg.worker?.model);
        if (directModel && directModel === scorerDefaultModel) {
          errors.push(
            `suite.scorer_defaults.model ("${scorerDefaults.model}") must not match suite.configurations[${i}].model ("${cfg.model}").`
          );
        }
        if (nestedWorkerModel && nestedWorkerModel === scorerDefaultModel) {
          errors.push(
            `suite.scorer_defaults.model ("${scorerDefaults.model}") must not match suite.configurations[${i}].worker.model ("${cfg.worker.model}").`
          );
        }
      }
    }
  }

  // Scorer labels and passing_score validation
  if (!isPlainObject(suite.scorer)) {
    errors.push("suite.scorer must be a plain object with labels and passing_score.");
  } else {
    parseScorerLabels(suite.scorer, errors);
  }

  return { ok: errors.length === 0, errors };
}

function resolvePassDecision(value, scorerInfo) {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    if (scorerInfo?.kind === "object") {
      return value >= scorerInfo.passingScore;
    }
    if (scorerInfo?.kind === "string") {
      return value >= scorerInfo.passingIndex;
    }
  }
  if (isNonEmptyString(value)) {
    const norm = value.trim().toLowerCase();
    if (scorerInfo?.kind === "object") {
      const hit = scorerInfo.labels.find((l) => l.label.toLowerCase() === norm);
      if (hit) return hit.score >= scorerInfo.passingScore;
    } else if (scorerInfo?.kind === "string") {
      const idx = scorerInfo.labels.findIndex((l) => l.toLowerCase() === norm);
      if (idx >= 0) return idx >= scorerInfo.passingIndex;
    }
    if (norm === "pass" || norm === "verified" || norm === "verified_with_caveats") {
      return true;
    }
    if (norm === "fail" || norm === "refuted") {
      return false;
    }
  }
  return null;
}

function createDryRunResult(task, scorerInfo, packed) {
  const promptTokens = Math.max(1, Math.ceil(packed.packedChars / 4));
  const completionTokens = 64;
  let verdict = "PASS";
  let score = undefined;

  if (isNonEmptyString(task.expected_verdict)) {
    verdict = task.expected_verdict.trim();
  } else if (scorerInfo?.kind === "object") {
    const passingLabel = scorerInfo.labels.find((l) => l.score >= scorerInfo.passingScore);
    if (passingLabel) {
      verdict = passingLabel.label;
      score = passingLabel.score;
    }
  } else if (scorerInfo?.kind === "string") {
    verdict = scorerInfo.labels[scorerInfo.passingIndex] || "PASS";
  }

  return {
    ok: true,
    dry_run: true,
    verdict,
    ...(score !== undefined ? { score } : {}),
    promptTokens,
    completionTokens,
    latencyMs: 0,
  };
}

function resolveTokenCount(rawValue, fallbackValue, runOk) {
  if (typeof rawValue === "number" && Number.isFinite(rawValue) && rawValue >= 0) {
    return rawValue;
  }
  return runOk ? fallbackValue : 0;
}

function evaluateRunAccuracy(rawResult, task, scorerInfo) {
  const hasScore = typeof rawResult?.score === "number" && Number.isFinite(rawResult.score);
  const scorePass = hasScore ? resolvePassDecision(rawResult.score, scorerInfo) : null;
  const verdictPass =
    rawResult?.verdict !== undefined && rawResult?.verdict !== null
      ? resolvePassDecision(rawResult.verdict, scorerInfo)
      : null;
  const predictedPass = hasScore
    ? scorePass
    : verdictPass !== null
      ? verdictPass
      : typeof rawResult?.passed === "boolean"
        ? rawResult.passed
        : null;

  const hasExpected = task.expected_verdict !== undefined && task.expected_verdict !== null;
  const expectedPass = hasExpected ? resolvePassDecision(task.expected_verdict, scorerInfo) : null;
  const verdictScoreConflict =
    hasScore && scorePass !== null && verdictPass !== null && scorePass !== verdictPass;
  if (verdictScoreConflict) {
    return { predictedPass, expectedPass, accurate: false, verdict_score_conflict: true };
  }

  if (!hasExpected) {
    return { predictedPass, expectedPass: null, accurate: predictedPass === true };
  }

  if (
    isNonEmptyString(task.expected_verdict) &&
    isNonEmptyString(rawResult?.verdict) &&
    task.expected_verdict.trim().toLowerCase() === rawResult.verdict.trim().toLowerCase()
  ) {
    if (expectedPass !== null && predictedPass !== null && predictedPass !== expectedPass) {
      return { predictedPass, expectedPass, accurate: false, verdict_score_conflict: true };
    }
    return { predictedPass, expectedPass, accurate: true };
  }

  if (expectedPass !== null && predictedPass !== null) {
    return { predictedPass, expectedPass, accurate: predictedPass === expectedPass };
  }
  return { predictedPass, expectedPass, accurate: false };
}

/**
 * Executes an offline, local-only, serialized replay benchmark across (configuration, task) pairs.
 */
export async function runReplayBench({
  suite,
  tasksById,
  runnerFn = null,
  env = process.env,
  configDir = null,
  ledger = null,
  maxCostUsd = 0.0,
  offline = true,
  parallel = 1,
} = {}) {
  const validation = validateReplaySuite(suite, tasksById);
  if (!validation.ok) {
    const err = new Error(`Invalid replay suite: ${validation.errors.join(" ")}`);
    err.code = "INVALID_REPLAY_SUITE";
    err.errors = validation.errors;
    throw err;
  }

  if (typeof maxCostUsd !== "number" || !Number.isFinite(maxCostUsd) || maxCostUsd < 0) {
    const err = new Error("maxCostUsd must be a non-negative finite number (default 0.0).");
    err.code = "INVALID_MAX_COST";
    throw err;
  }
  if (maxCostUsd > 0) {
    const err = new Error(
      `Replay bench enforces local-only $0.00 default; maxCostUsd=${maxCostUsd} is refused.`
    );
    err.code = "COST_CAP_EXCEEDED";
    throw err;
  }

  const effectiveMaxCostUsd = 0.0;
  const effectiveOffline = true;
  // Single-GPU default serializes execution even if a caller passes parallel > 1.
  const effectiveParallel = parallel > 1 ? 1 : 1;
  void offline;

  const activeLedger = ledger || (configDir ? createLedger({ configDir, env }) : null);
  const scorerInfo = parseScorerLabels(suite.scorer, []);
  const seenPrefixHashes = new Set();
  const runs = [];
  let passedAccuracy = 0;
  let prefixCacheEligibleRuns = 0;
  let totalLatencyMs = 0;
  let totalSavingsUsd = 0;

  for (const configuration of suite.configurations) {
    const configId = configuration.id || configuration.name || configuration.model || configuration.worker?.model || "default";
    const modelName = configuration.model || configuration.worker?.model || suite.worker_defaults.model;
    const backendId = configuration.backend_id || configuration.backend || "local";
    const tier = configuration.tier || suite.worker_defaults.tier || "fast";

    for (const taskId of suite.tasks) {
      const task = tasksById[taskId];
      const packed = buildReplayPayload({
        content: task.content || "",
        context: task.context || "",
        task: task.prompt || "",
        lenses: [suite.scorer.id || "correctness"],
      });

      const prefixBytes = Buffer.byteLength(packed.prefix, "utf8");
      const prefixHash = crypto.createHash("sha256").update(packed.prefix, "utf8").digest("hex");
      const prefixCacheHit = prefixBytes > 0 && seenPrefixHashes.has(prefixHash);
      if (prefixBytes > 0) {
        prefixCacheEligibleRuns += 1;
        seenPrefixHashes.add(prefixHash);
      }

      const effectiveEnv = { ...env, FUSION_OFFLINE: "1" };
      const startedAt = Date.now();
      const rawResult = runnerFn
        ? await runnerFn({
            configuration,
            task,
            packed,
            maxCostUsd: effectiveMaxCostUsd,
            offline: effectiveOffline,
            env: effectiveEnv,
          })
        : createDryRunResult(task, scorerInfo, packed);

      const latencyMs =
        typeof rawResult?.latencyMs === "number" && Number.isFinite(rawResult.latencyMs) && rawResult.latencyMs >= 0
          ? rawResult.latencyMs
          : Date.now() - startedAt;

      const { predictedPass, expectedPass, accurate, verdict_score_conflict: verdictScoreConflict } =
        evaluateRunAccuracy(rawResult, task, scorerInfo);
      if (accurate) {
        passedAccuracy += 1;
      }

      const runOk = rawResult?.ok !== false;
      const promptTokens = resolveTokenCount(
        rawResult?.promptTokens ?? rawResult?.usage?.promptTokens ?? rawResult?.prompt_tokens,
        Math.ceil(packed.packedChars / 4),
        runOk
      );
      const completionTokens = resolveTokenCount(
        rawResult?.completionTokens ?? rawResult?.usage?.completionTokens ?? rawResult?.completion_tokens,
        64,
        runOk
      );

      let estimatedSavingsUsd = 0;
      if (activeLedger && typeof activeLedger.recordEvent === "function") {
        const record = activeLedger.recordEvent({
          tool: "replay_bench",
          backend_id: backendId,
          model: modelName,
          locality: "local",
          tier,
          task_label: `${suite.id}:${configId}:${taskId}`,
          ok: runOk,
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          latency_ms: latencyMs,
          estimated_cost_usd: 0,
        });
        estimatedSavingsUsd = Number(record?.estimated_savings_usd || 0);
      } else if (runOk) {
        estimatedSavingsUsd = estimateTokenFloorSavingsUsd(promptTokens, completionTokens);
      }

      totalLatencyMs += latencyMs;
      totalSavingsUsd += estimatedSavingsUsd;

      runs.push({
        configuration_id: configId,
        model: modelName,
        task_id: taskId,
        verdict: rawResult?.verdict ?? null,
        expected_verdict: task.expected_verdict ?? null,
        predicted_pass: predictedPass,
        expected_pass: expectedPass,
        accurate,
        ...(verdictScoreConflict ? { verdict_score_conflict: true } : {}),
        prefixBytes,
        prefixHash,
        prefixCacheHit,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        latencyMs,
        estimated_savings_usd: estimatedSavingsUsd,
        ...(rawResult?.dry_run ? { dry_run: true } : {}),
      });
    }
  }

  const totalRuns = runs.length;
  return {
    ok: true,
    suite_id: suite.id,
    privacy_mode: "local-only",
    max_cost_usd: 0,
    offline: true,
    parallel: effectiveParallel,
    total_runs: totalRuns,
    passed_accuracy: passedAccuracy,
    accuracy_pct: totalRuns > 0 ? Number(((passedAccuracy / totalRuns) * 100).toFixed(1)) : 0,
    prefix_cache_eligible_runs: prefixCacheEligibleRuns,
    total_latency_ms: totalLatencyMs,
    total_estimated_savings_usd: Number(totalSavingsUsd.toFixed(6)),
    runs,
  };
}

function parseCliArgs(argv) {
  const args = { suitePath: null, tasksDir: null, dryRun: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--suite") {
      args.suitePath = argv[i + 1] ?? null;
      i += 1;
    } else if (token === "--tasks-dir") {
      args.tasksDir = argv[i + 1] ?? null;
      i += 1;
    } else if (token === "--dry-run") {
      args.dryRun = true;
    } else if (token === "--json") {
      args.json = true;
    } else {
      throw new Error(`Unknown CLI argument: ${token}`);
    }
  }
  return args;
}

function loadTasksFromDir(tasksDir) {
  const entries = fs.readdirSync(tasksDir, { withFileTypes: true });
  const tasksById = {};
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".json")) continue;
    const fullPath = path.join(tasksDir, entry.name);
    const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8"));
    const taskId = isNonEmptyString(parsed?.id)
      ? parsed.id.trim()
      : path.basename(entry.name, path.extname(entry.name));
    if (Object.prototype.hasOwnProperty.call(tasksById, taskId)) {
      throw new Error(`Duplicate task ID "${taskId}" found in ${entry.name}.`);
    }
    tasksById[taskId] = parsed;
  }
  return tasksById;
}

async function main() {
  let cli;
  try {
    cli = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  if (!cli.suitePath || !cli.tasksDir) {
    process.stderr.write(
      "Usage: node scripts/run_replay_bench.mjs --suite <path> --tasks-dir <path> --dry-run [--json]\n"
    );
    process.exitCode = 1;
    return;
  }
  if (!cli.dryRun) {
    process.stderr.write(
      "Error: Offline replay CLI requires --dry-run (no live model runner configured).\n"
    );
    process.exitCode = 1;
    return;
  }

  try {
    const suite = JSON.parse(fs.readFileSync(path.resolve(cli.suitePath), "utf8"));
    const tasksById = loadTasksFromDir(path.resolve(cli.tasksDir));
    const report = await runReplayBench({
      suite,
      tasksById,
      runnerFn: null,
      maxCostUsd: 0.0,
      offline: true,
      parallel: 1,
    });
    if (cli.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(
        `replay-bench ${report.suite_id}: ok=${report.ok} | runs=${report.total_runs} | ` +
          `accuracy=${report.passed_accuracy}/${report.total_runs} (${report.accuracy_pct}%) | ` +
          `prefix_eligible=${report.prefix_cache_eligible_runs} | ` +
          `savings=$${report.total_estimated_savings_usd.toFixed(6)}\n`
      );
    }
    process.exitCode = 0;
  } catch (err) {
    if (cli.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, error: err.message, code: err.code || "ERROR", errors: err.errors || [] }, null, 2)}\n`
      );
    } else {
      process.stderr.write(`Error: ${err.message}\n`);
      if (Array.isArray(err.errors)) {
        for (const e of err.errors) {
          process.stderr.write(`  - ${e}\n`);
        }
      }
    }
    process.exitCode = 1;
  }
}

function safeRealpath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  (() => {
    const lhs = safeRealpath(process.argv[1]);
    const rhs = safeRealpath(fileURLToPath(import.meta.url));
    return process.platform === "win32"
      ? lhs.toLowerCase() === rhs.toLowerCase()
      : lhs === rhs;
  })();

if (isDirectRun) {
  await main();
}
