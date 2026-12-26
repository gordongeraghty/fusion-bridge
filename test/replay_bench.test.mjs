import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runReplayBench, validateReplaySuite } from "../scripts/run_replay_bench.mjs";
import { createLedger } from "../src/observability/ledger.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "scripts", "run_replay_bench.mjs");
const VALID_SHA = "0123456789abcdef0123456789abcdef01234567";

function makeFixture() {
  const suite = {
    id: "ofs-smoke-suite",
    name: "OFS Smoke Replay Suite",
    tasks: ["task-1"],
    configurations: [
      { id: "cfg-fast", backend_id: "local", model: "gemma4-26b", tier: "fast" },
      { id: "cfg-alt", backend_id: "local", model: "qwen4-35b-a3b", tier: "fast" },
    ],
    worker_defaults: { model: "gemma4-26b", tier: "fast" },
    scorer_defaults: { model: "muse-glimmer-30b" },
    scorer: {
      id: "correctness",
      labels: [
        { label: "REFUTED", score: 0 },
        { label: "VERIFIED_WITH_CAVEATS", score: 0.5 },
        { label: "VERIFIED", score: 1 },
      ],
      passing_score: 0.5,
    },
  };
  const tasksById = {
    "task-1": {
      id: "task-1",
      title: "Check null guard",
      prompt: "Audit diff for missing null check",
      content: "=== File: src/auth.mjs ===\nexport function check(user) { return user.role; }\n",
      context: "Zero runtime dependencies.",
      expected_verdict: "REFUTED",
      starting_repo_refs: {
        "fusion-bridge": VALID_SHA,
      },
    },
  };
  return { suite, tasksById };
}

test("validateReplaySuite accepts a valid fixture and rejects invalid SHAs", () => {
  const { suite, tasksById } = makeFixture();
  assert.deepEqual(validateReplaySuite(suite, tasksById), { ok: true, errors: [] });

  const shortSha = makeFixture();
  shortSha.tasksById["task-1"].starting_repo_refs["fusion-bridge"] = "0123456789abcdef";
  assert.equal(validateReplaySuite(shortSha.suite, shortSha.tasksById).ok, false);

  const nonHexSha = makeFixture();
  nonHexSha.tasksById["task-1"].starting_repo_refs["fusion-bridge"] = "zzzz456789abcdef0123456789abcdef01234567";
  assert.equal(validateReplaySuite(nonHexSha.suite, nonHexSha.tasksById).ok, false);
});

test("validateReplaySuite enforces 1:1 suite-to-task parity and rejects duplicate task IDs", () => {
  const missing = makeFixture();
  missing.suite.tasks.push("task-missing");
  assert.equal(validateReplaySuite(missing.suite, missing.tasksById).ok, false);

  const extra = makeFixture();
  extra.tasksById["task-extra"] = {
    ...extra.tasksById["task-1"],
    id: "task-extra",
  };
  assert.equal(validateReplaySuite(extra.suite, extra.tasksById).ok, false);

  const dup = makeFixture();
  dup.suite.tasks = ["task-1", "task-1"];
  assert.equal(validateReplaySuite(dup.suite, dup.tasksById).ok, false);
});

test("validateReplaySuite enforces strict scorer_defaults vs worker_defaults/config model isolation", () => {
  const missingModel = makeFixture();
  delete missingModel.suite.scorer_defaults.model;
  assert.equal(validateReplaySuite(missingModel.suite, missingModel.tasksById).ok, false);

  const inheritsWorker = makeFixture();
  inheritsWorker.suite.scorer_defaults.model = "GEMMA4-26B";
  assert.equal(validateReplaySuite(inheritsWorker.suite, inheritsWorker.tasksById).ok, false);

  const matchesConfigModel = makeFixture();
  matchesConfigModel.suite.scorer_defaults.model = "qwen4-35b-a3b";
  assert.equal(validateReplaySuite(matchesConfigModel.suite, matchesConfigModel.tasksById).ok, false);

  const matchesNestedWorker = makeFixture();
  matchesNestedWorker.suite.configurations[1] = {
    id: "cfg-nested",
    worker: { model: "muse-glimmer-30b" },
  };
  assert.equal(validateReplaySuite(matchesNestedWorker.suite, matchesNestedWorker.tasksById).ok, false);
});

test("validateReplaySuite requires >= 2 discrete labels spanning passing_score", () => {
  const singleLabel = makeFixture();
  singleLabel.suite.scorer.labels = [{ label: "PASS", score: 1 }];
  singleLabel.suite.scorer.passing_score = 1;
  assert.equal(validateReplaySuite(singleLabel.suite, singleLabel.tasksById).ok, false);

  const aboveMax = makeFixture();
  aboveMax.suite.scorer.passing_score = 1;
  assert.equal(validateReplaySuite(aboveMax.suite, aboveMax.tasksById).ok, false);

  const belowMin = makeFixture();
  belowMin.suite.scorer.passing_score = 0;
  assert.equal(validateReplaySuite(belowMin.suite, belowMin.tasksById).ok, false);

  const validStrings = makeFixture();
  validStrings.suite.scorer.labels = ["REFUTED", "VERIFIED_WITH_CAVEATS", "VERIFIED"];
  validStrings.suite.scorer.passing_score = "VERIFIED_WITH_CAVEATS";
  assert.equal(validateReplaySuite(validStrings.suite, validStrings.tasksById).ok, true);

  const invalidStringPass = makeFixture();
  invalidStringPass.suite.scorer.labels = ["REFUTED", "VERIFIED"];
  invalidStringPass.suite.scorer.passing_score = "REFUTED";
  assert.equal(validateReplaySuite(invalidStringPass.suite, invalidStringPass.tasksById).ok, false);
});

test("runReplayBench enforces local-only defaults, refuses maxCostUsd > 0, serializes runs, tracks prefix cache hits, accuracy, and ledger savings", async () => {
  const { suite, tasksById } = makeFixture();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-replay-ledger-"));
  try {
    await assert.rejects(
      () => runReplayBench({ suite, tasksById, maxCostUsd: 0.25 }),
      (err) => err.code === "COST_CAP_EXCEEDED"
    );

    const ledger = createLedger({ configDir: tmpDir });
    let active = 0;
    let maxConcurrentSeen = 0;
    const verdicts = ["REFUTED", "VERIFIED"];
    let callIdx = 0;

    const report = await runReplayBench({
      suite,
      tasksById,
      ledger,
      parallel: 4,
      runnerFn: async ({ offline, maxCostUsd, env }) => {
        active += 1;
        maxConcurrentSeen = Math.max(maxConcurrentSeen, active);
        assert.equal(offline, true);
        assert.equal(maxCostUsd, 0);
        assert.equal(env.FUSION_OFFLINE, "1");
        await new Promise((r) => setTimeout(r, 10));
        const verdict = verdicts[callIdx];
        callIdx += 1;
        active -= 1;
        return {
          verdict,
          promptTokens: 500,
          completionTokens: 100,
          latencyMs: 12,
        };
      },
    });

    assert.equal(report.ok, true);
    assert.equal(report.privacy_mode, "local-only");
    assert.equal(report.max_cost_usd, 0);
    assert.equal(report.offline, true);
    assert.equal(report.parallel, 1);
    assert.equal(maxConcurrentSeen, 1);
    assert.equal(report.total_runs, 2);
    assert.equal(report.passed_accuracy, 1);
    assert.equal(report.accuracy_pct, 50);
    assert.equal(report.prefix_cache_eligible_runs, 2);
    assert.equal(report.runs[0].prefixCacheHit, false);
    assert.equal(report.runs[1].prefixCacheHit, true);
    assert.equal(report.runs[0].prefixHash, report.runs[1].prefixHash);
    assert.ok(report.runs[0].prefixBytes > 0);
    assert.ok(report.total_estimated_savings_usd > 0);

    const scorecard = ledger.getScorecard();
    assert.equal(scorecard.total_calls, 2);
    assert.ok(scorecard.total_estimated_savings_usd > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI --dry-run --json exits 0 on valid temp fixtures and 1 on invalid suite", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-replay-cli-"));
  try {
    const tasksDir = path.join(tmpDir, "tasks");
    fs.mkdirSync(tasksDir, { recursive: true });
    const { suite, tasksById } = makeFixture();

    const suitePath = path.join(tmpDir, "suite.json");
    const badSuitePath = path.join(tmpDir, "bad-suite.json");
    fs.writeFileSync(suitePath, JSON.stringify(suite, null, 2), "utf8");
    fs.writeFileSync(path.join(tasksDir, "task-1.json"), JSON.stringify(tasksById["task-1"], null, 2), "utf8");

    const okRes = await execFileAsync(process.execPath, [
      CLI_PATH,
      "--suite",
      suitePath,
      "--tasks-dir",
      tasksDir,
      "--dry-run",
      "--json",
    ]);
    const okJson = JSON.parse(okRes.stdout);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.privacy_mode, "local-only");
    assert.equal(okJson.total_runs, 2);
    assert.equal(okJson.runs[0].dry_run, true);

    const badSuite = { ...suite, scorer_defaults: { model: "gemma4-26b" } };
    fs.writeFileSync(badSuitePath, JSON.stringify(badSuite, null, 2), "utf8");

    let exitCode = 0;
    let badStdout = "";
    try {
      await execFileAsync(process.execPath, [
        CLI_PATH,
        "--suite",
        badSuitePath,
        "--tasks-dir",
        tasksDir,
        "--dry-run",
        "--json",
      ]);
    } catch (err) {
      exitCode = err.code;
      badStdout = err.stdout;
    }
    assert.equal(exitCode, 1);
    const badJson = JSON.parse(badStdout);
    assert.equal(badJson.ok, false);
    assert.equal(badJson.code, "INVALID_REPLAY_SUITE");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runReplayBench preserves explicit 0 tokens, records 0 on failed runs, and flags verdict/score conflicts", async () => {
  const { suite, tasksById } = makeFixture();
  const responses = [
    { ok: true, verdict: "REFUTED", score: 0, promptTokens: 0, completionTokens: 0, latencyMs: 5 },
    { ok: false, verdict: "REFUTED", score: 1, latencyMs: 7 },
  ];
  let idx = 0;

  const report = await runReplayBench({
    suite,
    tasksById,
    runnerFn: async () => responses[idx++],
  });

  assert.equal(report.runs[0].prompt_tokens, 0);
  assert.equal(report.runs[0].completion_tokens, 0);
  assert.equal(report.runs[0].accurate, true);
  assert.equal(report.runs[0].verdict_score_conflict, undefined);

  assert.equal(report.runs[1].prompt_tokens, 0);
  assert.equal(report.runs[1].completion_tokens, 0);
  assert.equal(report.runs[1].accurate, false);
  assert.equal(report.runs[1].verdict_score_conflict, true);
  assert.equal(report.passed_accuracy, 1);
});

test("CLI rejects duplicate task IDs across separate JSON files", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-replay-dup-id-"));
  try {
    const tasksDir = path.join(tmpDir, "tasks");
    fs.mkdirSync(tasksDir, { recursive: true });
    const { suite, tasksById } = makeFixture();

    const suitePath = path.join(tmpDir, "suite.json");
    fs.writeFileSync(suitePath, JSON.stringify(suite, null, 2), "utf8");
    fs.writeFileSync(path.join(tasksDir, "a.json"), JSON.stringify(tasksById["task-1"], null, 2), "utf8");
    fs.writeFileSync(path.join(tasksDir, "b.json"), JSON.stringify(tasksById["task-1"], null, 2), "utf8");

    let exitCode = 0;
    let stdout = "";
    try {
      await execFileAsync(process.execPath, [
        CLI_PATH,
        "--suite",
        suitePath,
        "--tasks-dir",
        tasksDir,
        "--dry-run",
        "--json",
      ]);
    } catch (err) {
      exitCode = err.code;
      stdout = err.stdout;
    }
    assert.equal(exitCode, 1);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /Duplicate task ID "task-1"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
