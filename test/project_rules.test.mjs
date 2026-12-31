import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runInit } from "../src/cli/init.mjs";
import { runServices } from "../src/cli/services.mjs";
import { loadConfig, validateConfig } from "../src/contracts/config_schema.mjs";
import { routeAndExecute } from "../src/router/capability_router.mjs";
import * as airlock from "../src/safety/airlock.mjs";
import { createInFlightLedger, evaluateDispatchLattice } from "../src/safety/policy_lattice.mjs";
import { assertCostNear, assertEvenGrowth } from "./helpers/steady_time.mjs";

const { deriveDispatchLatticeInput, evaluateAirlock, isRestrictedPolicyRepo, selectStrictestPolicyRepo } = airlock;

const CLOUD = "https://api.openai.com/v1";

function hybrid(rules) {
  return {
    privacy_mode: "hybrid",
    cloud_spend_opt_in: true,
    max_cost_usd: 1.0,
    local_backends: [],
    ...(rules ? { project_rules: rules } : {}),
  };
}

function cfg(rules) {
  const res = validateConfig(hybrid(rules));
  assert.deepEqual(res.errors, []);
  return res.config;
}

function cloudCheck(config, repoName, extra = {}) {
  return evaluateAirlock({
    targetUrl: CLOUD,
    locality: "cloud",
    costTier: "low",
    estimatedCostUsd: 0.01,
    config,
    repoName,
    env: {},
    ...extra,
  });
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-rules-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function candidate(overrides = {}) {
  return {
    candidate_id: "paid:cloud",
    backend_id: "openai",
    backend: "openai",
    provider: "openai",
    base_url: CLOUD,
    api_key: "sk-made-up",
    api_key_env: "OPENAI_API_KEY",
    model: "gpt-6-luna",
    modalities: ["text"],
    locality: "cloud",
    cost_tier: "low",
    tier: "deep",
    context_window: 128000,
    reachable: true,
    ...overrides,
  };
}

const LOCAL_QWEN = candidate({
  candidate_id: "local:qwen",
  backend_id: "llama-server",
  backend: "llama-server",
  provider: "llama-server",
  base_url: "http://127.0.0.1:8080/v1",
  api_key_env: "",
  model: "Qwen4-35B-A3B",
  locality: "local",
  cost_tier: "free",
  tier: "fast",
});

test("project_rules is absent by default and changes nothing until set", () => {
  assert.equal("project_rules" in validateConfig({}).config, false);
  assert.equal(cloudCheck(cfg(), "/work/acme-secret/app").allowed, true);
  const set = cfg({ local_only: ["acme-secret"] });
  assert.deepEqual(set.project_rules, { local_only: ["acme-secret"] });
  const blocked = cloudCheck(set, "/work/acme-secret/app");
  assert.equal(blocked.code, "DENY_LETHAL_TRIFECTA_EGRESS");
  assert.match(blocked.reason, /This project is set to local_only in project_rules/);
  const free = cloudCheck(set, "/work/acme-secret/app", { costTier: "free", estimatedCostUsd: 0, publicOnly: true, confidentialityTier: "public" });
  assert.equal(free.code, "DENY_BILLING_TIER_CONTAMINATION");
  assert.match(free.reason, /This project is set to local_only in project_rules/);
});

test("project_rules of the wrong shape is an error that names the setting", () => {
  const bad = [
    null,
    "acme",
    ["acme"],
    { local: ["acme"] },
    { local_only: "acme" },
    { local_only: [1] },
    { local_only: [""] },
    { local_only: ["   "] },
    { local_only: ["a\nb"] },
    { local_only: ["a\u2028b"] },
    { local_only: ["x".repeat(201)] },
    { no_qwen: Array.from({ length: 101 }, (_, i) => `p${i}`) },
    { no_free_cloud: ["work/acme"] },
    { no_free_cloud: ["work\\acme"] },
    { no_free_cloud: ["work|acme"] },
    JSON.parse('{"__proto__": ["acme"]}'),
  ];
  for (const value of bad) {
    const res = validateConfig({ project_rules: value });
    assert.equal(res.ok, false, JSON.stringify(value));
    assert.match(res.errors.join(" "), /project_rules/, JSON.stringify(value));
  }
  const limit = { local_only: Array.from({ length: 100 }, () => "x".repeat(200)) };
  assert.equal(validateConfig({ project_rules: limit }).ok, true);
  assert.deepEqual(validateConfig({ project_rules: {} }).errors, []);
});

test("a plain word matches any folder that contains it; * matches one whole folder name", () => {
  const config = cfg({ local_only: ["ACME", "lab-*", "*-vault", "cme-*", "my project", "café", "a.c", "(x)+", "in*mid*end"] });
  const restricted = (name) => isRestrictedPolicyRepo(name, config.project_rules);
  for (const name of [
    "acme",
    "C:\\work\\acme-public\\app",
    "/home/u/_acme_private_x",
    "/srv/Acme",
    "D:\\acme\\",
    "/srv/acme///",
    "x|acme",
    "lab-shop",
    "C:\\work\\LAB-shop",
    "/work/lab-shop/sub",
    "/work/gold-vault",
    "/work/My Project Two",
    "/work/CAFÉ-site",
    "/work/cafe\u0301",
    "/work/a.c",
    "/work/(x)+",
    "/work/in-the-mid-of-the-end",
  ]) {
    assert.equal(restricted(name), true, name);
  }
  for (const name of [
    "",
    "C:\\",
    "/",
    "/work/ac-me",
    "/work/my-lab-shop",
    "/work/gold-vault-2",
    "/work/acm/e",
    "/work/abc",
    "/work/xx",
    "/work/in-the-end",
  ]) {
    assert.equal(restricted(name), false, name);
  }
  // A whole-name pattern must not match in the middle of a folder name.
  assert.equal(isRestrictedPolicyRepo("/work/acme-view", { local_only: ["cme-*"] }), false);
  assert.equal(isRestrictedPolicyRepo("/work/cme-view", { local_only: ["cme-*"] }), true);
});

test("matching stays fast on hostile names and patterns", async () => {
  const rules = { local_only: ["*a".repeat(99) + "*b", "(a+)+$", "a*".repeat(99) + "c"] };
  const hostile = (size) => `/work/${"a".repeat(size)}!/${"a|".repeat(size / 10)}`;
  // A pattern that tries every split would not end at all. In a program of its own it can be stopped.
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import { isRestrictedPolicyRepo } from ${JSON.stringify(new URL("../src/safety/airlock.mjs", import.meta.url).href)};
      console.log(isRestrictedPolicyRepo(${JSON.stringify(hostile(1000))}, ${JSON.stringify(rules)}));`],
    { encoding: "utf8", timeout: 60_000 }
  );
  assert.equal(child.stdout.trim(), "false", "a short hostile name took more than a minute");
  await assertEvenGrowth((name) => assert.equal(isRestrictedPolicyRepo(name, rules), false), hostile, 200_000, "a hostile name");
  // Against only folding and splitting the same text: about 20 times as long now.
  const long = hostile(200_000);
  await assertCostNear(
    () => assert.equal(isRestrictedPolicyRepo(long, rules), false),
    () => long.normalize("NFC").toLowerCase().split(/[\\/|]+/).filter(Boolean),
    100,
    "a hostile name"
  );
  assert.equal(isRestrictedPolicyRepo(`/w/${"a".repeat(120)}b`, rules), true);
});

test("the strictest folder wins and no_qwen from another folder still applies", () => {
  const rules = { local_only: ["acme-secret"], no_free_cloud: ["acme-shop"], no_qwen: ["lab-notes"] };
  for (const anchors of [
    ["/w/lab-notes", "/w/acme-secret", "/w/acme-shop"],
    ["/w/acme-shop", "/w/acme-secret", "/w/lab-notes"],
  ]) {
    const picked = selectStrictestPolicyRepo(anchors, rules);
    const derived = deriveDispatchLatticeInput({ config: cfg(rules), repoName: picked });
    assert.equal(derived.integrity, "UNTRUSTED");
    assert.equal(derived.dataClass, "COMMERCIAL");
    assert.equal(derived.noQwen, true);
  }
  assert.equal(selectStrictestPolicyRepo(["/w/open"], rules), "");
  assert.equal(selectStrictestPolicyRepo(["/w/lab-notes"], undefined), "");
  assert.equal(isRestrictedPolicyRepo("/w/lab-notes", rules), true);
});

test("a caller's labels never weaken a project rule", () => {
  const config = { ...cfg({ local_only: ["acme-secret"], no_free_cloud: ["acme-shop"] }), data_class: "PUBLIC", integrity: "TRUSTED", confidentiality: "PUBLIC" };
  const weak = { dataClass: "PUBLIC", latticeConfidentiality: "PUBLIC", integrity: "TRUSTED", routeTier: "LOCAL_AIRGAP", confidentialityTier: "public" };
  assert.equal(cloudCheck(config, "/w/acme-secret", weak).code, "DENY_LETHAL_TRIFECTA_EGRESS");
  const shop = deriveDispatchLatticeInput({ config, repoName: "/w/acme-shop", locality: "cloud", targetUrl: CLOUD, ...weak });
  assert.equal(shop.dataClass, "COMMERCIAL");
});

test("routing applies the rules of the server folder and ignores a weaker caller name", async () => {
  const config = cfg({ local_only: ["acme-secret"], no_qwen: ["lab-notes"] });
  let calls = 0;
  const deps = { callLlm: async () => { calls += 1; return { ok: true, model: "m", text: "bad" }; } };
  const run = (request, runtime) =>
    routeAndExecute(
      { task: "check", ...request },
      { hardware: { gpuCount: 1 }, inFlightLedger: createInFlightLedger(), deps, ...runtime }
    );
  await assert.rejects(
    run(
      { targetLocality: "cloud", confidentiality: "public", repoName: "open-demo" },
      { config, repoRoot: "/w/lab-notes/acme-secret", candidates: [candidate()] }
    ),
    (err) => err.code === "DENY_LETHAL_TRIFECTA_EGRESS"
  );
  await assert.rejects(
    run(
      { targetLocality: "local", repoName: "open-demo" },
      { config, repoRoot: "/w/acme-secret", repoName: "/w/lab-notes", candidates: [LOCAL_QWEN] }
    ),
    (err) => err.code === "DENY_REPO_MODEL_POLICY_LOCK"
  );
  assert.equal(calls, 0);
});

test("the policy lattice takes noQwen as a yes or no and holds no project name", () => {
  const base = { dataClass: "PERSONAL", confidentiality: "PRIVATE", integrity: "TRUSTED", routeTier: "LOCAL_AIRGAP", modelId: "Qwen4-35B-A3B" };
  assert.equal(evaluateDispatchLattice({ ...base, noQwen: true }).reason, "DENY_REPO_MODEL_POLICY_LOCK");
  assert.equal(evaluateDispatchLattice({ ...base, noQwen: true, modelId: "gemma4" }).allowed, true);
  assert.equal(evaluateDispatchLattice(base).allowed, true);
  assert.equal(evaluateDispatchLattice({ ...base, noQwen: "yes" }).reason, "DENY_MALFORMED_POLICY_LABEL");
  assert.equal(createInFlightLedger().reserve("r1", { ...base, noQwen: true }).allowed, false);
});

test("project_rules survives loading, custom presets and services enable and disable", async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, "config.json");
  const rules = { local_only: ["acme-secret"], no_free_cloud: [], no_qwen: ["lab-*"] };
  fs.writeFileSync(
    configPath,
    JSON.stringify({ project_rules: rules, active_preset: "mine", custom_presets: { mine: { privacy_mode: "hybrid" } } })
  );
  const env = { FUSION_CONFIG_DIR: dir, FUSION_PRIVACY_MODE: "cloud" };
  assert.deepEqual(loadConfig({ env }).project_rules, rules);
  const sink = { write: () => true };
  for (const action of ["enable", "disable"]) {
    const res = await runServices({ action, targets: ["ollama"], env, stdout: sink, stderr: sink });
    assert.equal(res.ok, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")).project_rules, rules);
  }
});

test("init keeps project_rules; --overwrite resets it with the other custom fields and says so", async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, "config.json");
  const rules = { local_only: ["acme-secret"] };
  let errText = "";
  const init = (extra) =>
    runInit({
      nonInteractive: true,
      offline: true,
      env: { FUSION_CONFIG_DIR: dir },
      homeDir: dir,
      cwd: dir,
      stdout: { write: () => true },
      stderr: { write: (s) => { errText += s; return true; } },
      deps: { probeHardware: async () => ({}), detectCloudEnvKeys: () => ({}) },
      ...extra,
    });
  fs.writeFileSync(configPath, JSON.stringify({ project_rules: rules }));
  assert.equal((await init({})).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")).project_rules, rules);
  assert.equal(errText, "");
  assert.equal((await init({ overwrite: true })).ok, true);
  assert.equal("project_rules" in JSON.parse(fs.readFileSync(configPath, "utf8")), false);
  assert.match(errText, /project_rules/);

  fs.writeFileSync(configPath, JSON.stringify({ project_rules: "acme" }));
  const bad = await init({});
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(" "), /project_rules/);
});
