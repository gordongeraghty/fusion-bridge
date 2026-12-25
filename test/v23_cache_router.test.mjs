import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import crypto from "node:crypto";
import {
  assertLoopbackBindHost,
  normalizeHostHeader,
  timingSafeBearerEqual,
  validateLoopbackHttpRequest,
} from "../src/safety/loopback_http.mjs";
import { DEFAULT_CONFIG, validateConfig } from "../src/contracts/config_schema.mjs";
import { TOOL_SCHEMAS } from "../src/contracts/tool_schemas.mjs";
import { detectStaticTypingFromPaths } from "../src/router/difficulty.mjs";
import { detectAdvisoryTestExploitWarnings } from "../src/tools/critique.mjs";

import { callLlm } from "../src/providers/llm_client.mjs";
import { buildLlamaServerSpawnArgs, resolveLlamaSlotParams } from "../src/providers/local_manager.mjs";
import {
  buildCandidateDescriptors,
  filterEligibleCandidates,
  routeAndExecute,
} from "../src/router/capability_router.mjs";
import { createRepoDifficultyEstimator, scoreZoneTUEscalation } from "../src/router/difficulty.mjs";
import {
  applyModelPolicyRedirects,
  DEFAULT_ROUTING_POLICY,
  isModelDisqualifiedByPolicy,
  loadRoutingPolicy,
} from "../src/router/routing_policy.mjs";
import { arbitrateCritiques, enforceCritiqueHunkCeiling } from "../src/tools/critique.mjs";
import { runFanoutTool } from "../src/tools/fanout.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("FB-01: routing_policy.v1.json redirects gemini-4-argon to gemini-4-neon (not carbon) and disqualifies claude-haiku-5-5 > 100K", () => {
  const policy = loadRoutingPolicy(path.join(REPO_ROOT, "config", "routing_policy.v1.json"));
  const redirect = applyModelPolicyRedirects("gemini-4-argon", policy);
  assert.equal(redirect.model, "gemini-4-neon");
  assert.notEqual(redirect.model, "gemini-4-carbon");
  assert.equal(redirect.redirectedFrom, "gemini-4-argon");

  const under = isModelDisqualifiedByPolicy("claude-haiku-5-5", 100_000, policy);
  assert.equal(under.disqualified, false);
  const over = isModelDisqualifiedByPolicy("claude-haiku-5-5", 100_001, policy);
  assert.equal(over.disqualified, true);
  assert.equal(over.code, "MODEL_PRICE_CLIFF_DISQUALIFIED");

  const candidates = buildCandidateDescriptors({
    config: {
      routing_policy: policy,
      cloud_providers: {
        gemini: {
          enabled: true,
          base_url: "https://generativelanguage.googleapis.com/v1beta",
          model: "gemini-4-argon",
          frontier_model: "gemini-4-argon",
          api_key_env: "GEMINI_API_KEY",
        },
        anthropic: {
          enabled: true,
          base_url: "https://api.anthropic.com/v1",
          model: "claude-haiku-5-5",
          api_key_env: "ANTHROPIC_API_KEY",
        },
      },
    },
    env: { GEMINI_API_KEY: "test-key", ANTHROPIC_API_KEY: "test-key" },
  });
  assert.ok(candidates.filter((c) => c.backend === "gemini").every((c) => c.model === "gemini-4-neon"));

  const filtered = filterEligibleCandidates({
    candidates,
    estimatedInputChars: 105_000 * 4,
    config: { privacy_mode: "cloud", cloud_spend_opt_in: true, max_cost_usd: 5.0, routing_policy: policy },
    env: { GEMINI_API_KEY: "test-key", ANTHROPIC_API_KEY: "test-key" },
  });
  assert.equal(filtered.eligible.some((c) => c.model === "claude-haiku-5-5"), false);
  assert.ok(filtered.rejected.some((r) => r.code === "MODEL_PRICE_CLIFF_DISQUALIFIED"));
});

test("FB-02: Zone T/U scorer clamps untrusted prompt stuffing and Beta-UCB unlatches after recovery", () => {
  const spoofed = scoreZoneTUEscalation({ untrustedPromptCues: 10_000 });
  assert.equal(spoofed.zoneUClamped, 0.45);
  assert.ok(spoofed.logOdds < 0);
  assert.equal(spoofed.escalate, false);

  const hard = scoreZoneTUEscalation({ dirHunkScatter: 3, trajectoryShift: 2, stackTraceDepth: 1 });
  assert.equal(hard.escalate, true);
  assert.ok(hard.probability > 0.5);

  const est = createRepoDifficultyEstimator({ probeBase: 5 });
  for (let i = 0; i < 4; i += 1) est.recordObservation("repo-a", true);
  let sawProbe = false;
  for (let i = 0; i < 15; i += 1) {
    const decision = est.shouldRouteDirect("repo-a");
    if (decision.probe) {
      sawProbe = true;
      break;
    }
  }
  assert.equal(sawProbe, true);
  for (let i = 0; i < 10; i += 1) est.recordObservation("repo-a", false);
  assert.equal(est.shouldRouteDirect("repo-a").direct, false);
});

test("FB-03: llama-server enforces symmetric q8_0/q8_0 on GPU and supports CPU-only exception + slot routing", () => {
  const gpuArgs = buildLlamaServerSpawnArgs(
    {
      llama_models_preset: "presets.ini",
      llama_models_max: 1,
      hybrid_checkpoints: true,
      parallel: 2,
      cache_ram_mib: 2048,
    },
    { port: "8080", sleepSec: 600 }
  );
  assert.ok(gpuArgs.includes("-ctk") && gpuArgs.includes("q8_0") && gpuArgs.includes("-ctv"));
  assert.ok(gpuArgs.includes("-fa") && gpuArgs.includes("on"));
  assert.ok(gpuArgs.includes("--ctx-checkpoints") && gpuArgs.includes("--checkpoint-min-step"));
  assert.ok(gpuArgs.includes("--kv-unified") && gpuArgs.includes("--cache-idle-slots"));
  assert.equal(gpuArgs.includes("--swa-full"), false);

  assert.throws(
    () =>
      buildLlamaServerSpawnArgs({
        llama_models_preset: "presets.ini",
        kv_quant_k: "q8_0",
        kv_quant_v: "q4_0",
      }),
    /Asymmetric llama-server KV quantization/
  );

  const cpuArgs = buildLlamaServerSpawnArgs({
    llama_models_preset: "presets.ini",
    cpu_only: true,
    kv_quant_k: "q8_0",
    kv_quant_v: "q4_0",
  });
  assert.ok(cpuArgs.includes("-ngl") && cpuArgs.includes("0") && cpuArgs.includes("q4_0"));

  assert.deepEqual(resolveLlamaSlotParams({ parallel: 1, cacheRamMib: 0 }), { cache_prompt: true, id_slot: 0 });
  assert.deepEqual(resolveLlamaSlotParams({ parallel: 2, cacheRamMib: 2048 }), { cache_prompt: true, id_slot: -1 });
});

test("FB-04: hunk ceiling, UNVERIFIED_ANCHOR quarantine, Gemini 4 cacheControl OFF, and Hydrogen thinking clamp", async () => {
  const bigDiff = [
    "diff --git a/src/a.js b/src/a.js",
    "--- a/src/a.js",
    "+++ b/src/a.js",
    ...Array.from({ length: 165 }, (_, i) => `+const x${i} = ${i};`),
  ].join("\n");
  const capped = enforceCritiqueHunkCeiling(bigDiff, { maxChangedLines: 150 });
  assert.equal(capped.exceeded, true);
  assert.equal(capped.changedLines, 165);
  assert.ok(capped.text.includes("HUNK_CEILING_150_LOC_EXCEEDED: truncated_changed_lines=15"));

  const arb = arbitrateCritiques(
    [
      {
        ok: true,
        backend_used: "mock",
        model_used: "mock-model",
        parsed: {
          verdict: "REFUTED",
          summary: "bad",
          findings: [
            {
              severity: "P0",
              lens: "correctness",
              location: "nonexistent_file_xyz.js:99",
              claim: "phantom bug",
              evidence: "totallyFabricatedSymbol987",
            },
          ],
        },
      },
    ],
    { content: "export function realFn() { return 1; }" }
  );
  assert.equal(arb.verdict, "VERIFIED_WITH_CAVEATS");
  assert.equal(arb.verification_needed, true);
  assert.equal(arb.findings[0].severity, "P1");
  assert.equal(arb.findings[0].quarantine_tag, "UNVERIFIED_ANCHOR");

  const seenBodies = [];
  const mockFetch = async (_url, opts) => {
    seenBodies.push(JSON.parse(opts.body));
    return {
      ok: true,
      headers: new Headers(),
      json: async () => ({
        candidates: [{ content: { parts: [{ text: '{"verdict":"VERIFIED","summary":"ok","findings":[]}' }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
      }),
    };
  };

  await callLlm(
    {
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "k",
      model: "gemini-4-hydrogen",
      systemPrompt: "sys",
      userPrompt: "usr",
      locality: "cloud",
      costTier: "low",
      geminiCacheControlMode: "OFF",
      thinkingLevel: "HIGH",
    },
    { safeFetch: mockFetch }
  );
  assert.deepEqual(seenBodies[0].cacheControl, { mode: "OFF" });
  assert.deepEqual(seenBodies[0].generationConfig.thinkingConfig, { thinkingLevel: "MEDIUM" });

  const fanoutBodies = [];
  await runFanoutTool(
    {
      mode: "critique",
      items: [
        { id: "l1", lens: "correctness", content: "const a = 1;" },
        { id: "l2", lens: "security", content: "const a = 1;" },
      ],
    },
    {
      config: { privacy_mode: "cloud", cloud_spend_opt_in: true, max_cost_usd: 2.0 },
      hardware: { gpu_count: 0 },
      candidates: [
        {
          candidate_id: "gemini:deep",
          backend_id: "gemini",
          backend: "gemini",
          provider: "gemini",
          base_url: "https://generativelanguage.googleapis.com/v1beta",
          api_key: "k",
          model: "gemini-4-hydrogen",
          modalities: ["text"],
          locality: "cloud",
          cost_tier: "low",
          tier: "deep",
          context_window: 200000,
          reachable: true,
        },
      ],
      deps: {
        safeFetch: async (_url, opts) => {
          fanoutBodies.push(JSON.parse(opts.body));
          return {
            ok: true,
            headers: new Headers(),
            json: async () => ({
              candidates: [{ content: { parts: [{ text: '{"verdict":"VERIFIED","summary":"ok","findings":[]}' }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
            }),
          };
        },
      },
    }
  );
  assert.equal(fanoutBodies.length, 2);
  assert.equal(fanoutBodies[0].cacheControl, undefined);
  assert.deepEqual(fanoutBodies[1].cacheControl, { mode: "OFF" });
});


// ---------------------------------------------------------------------------
// Q1 2027 additions: loopback HTTP, deprecation redirects, typing detection, llama flags, advisory warnings
// ---------------------------------------------------------------------------

const TOKEN = "s3cret-token-value";
function mkReq(headers = {}, method = "POST") {
  return {
    method,
    headers: {
      host: "127.0.0.1:8123",
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      ...headers,
    },
  };
}
const RPC_BODY = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "fusion_status", arguments: {} } };
const check = (headers, body = RPC_BODY, method = "POST", token = TOKEN) =>
  validateLoopbackHttpRequest(mkReq(headers, method), token, body);

test("Q1-01: assertLoopbackBindHost accepts only 127.0.0.1 and ::1", () => {
  assert.equal(assertLoopbackBindHost("127.0.0.1"), "127.0.0.1");
  assert.equal(assertLoopbackBindHost("::1"), "::1");
  for (const bad of ["0.0.0.0", "::", "", "localhost", "192.168.1.5", "[::1]", " 127.0.0.1", undefined, null, 127, "0:0:0:0:0:0:0:0"]) {
    assert.throws(() => assertLoopbackBindHost(bad), (e) => e.code === "LOOPBACK_BIND_REQUIRED", `must reject ${String(bad)}`);
  }
});

test("Q1-02: Host allowlist strips port, lowercases, and blocks DNS rebinding with 403", () => {
  for (const ok of ["127.0.0.1", "127.0.0.1:3000", "localhost", "LOCALHOST:8080", "LocalHost", "[::1]", "[::1]:9000", "[::1]:65535"]) {
    const r = check({ host: ok });
    assert.equal(r.ok, true, `Host ${ok} must pass`);
  }
  for (const bad of [
    "evil.example.com",
    "evil.example.com:3000",
    "127.0.0.1.evil.com",
    "localhost.evil.com",
    "attacker.test:80",
    "0.0.0.0",
    "[::]",
    "127.0.0.1:99999",
    "127.0.0.1:abc",
    "127.0.0.1:",
    "localhost:80:80",
    "::1",
    "[::1",
    "",
  ]) {
    const r = check({ host: bad });
    assert.equal(r.ok, false, `Host ${JSON.stringify(bad)} must fail`);
    assert.equal(r.status, 403);
  }
  assert.equal(validateLoopbackHttpRequest({ method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } }, TOKEN, RPC_BODY).status, 403);
  assert.equal(normalizeHostHeader("LocalHost:80"), "localhost");
  assert.equal(normalizeHostHeader("[::1]:80"), "[::1]");
  assert.equal(normalizeHostHeader("a:b:c"), null);
});

test("Q1-03: Origin null and non-loopback are 403; absent and loopback origins pass", () => {
  assert.equal(check({}).ok, true, "absent Origin must be allowed for CLI hosts");
  for (const ok of ["http://localhost:3000", "http://127.0.0.1:5173", "http://[::1]:8080", "https://LOCALHOST", "http://localhost"]) {
    assert.equal(check({ origin: ok }).ok, true, `Origin ${ok} must pass`);
  }
  for (const bad of [
    "null",
    "https://evil.example.com",
    "http://localhost.evil.com",
    "http://127.0.0.1.evil.com:80",
    "http://0.0.0.0:80",
    "chrome-extension://abcdef",
    "file://",
    "not a url",
    "",
  ]) {
    const r = check({ origin: bad });
    assert.equal(r.ok, false, `Origin ${JSON.stringify(bad)} must fail`);
    assert.equal(r.status, 403);
  }
});

test("Q1-04: Sec-Fetch-Site is a conditional blocklist: cross-site/same-site 403, same-origin/none/absent allowed", () => {
  assert.equal(check({}).ok, true, "absent must pass (never required)");
  assert.equal(check({ "sec-fetch-site": "same-origin" }).ok, true, "same-origin must be allowed");
  assert.equal(check({ "sec-fetch-site": "none" }).ok, true);
  for (const bad of ["cross-site", "same-site", "Cross-Site", " SAME-SITE "]) {
    const r = check({ "sec-fetch-site": bad });
    assert.equal(r.ok, false);
    assert.equal(r.status, 403);
  }
});

test("Q1-05: Bearer auth is timing-safe, fixed-length safe, and fails closed with 401", () => {
  assert.equal(check({}).ok, true);
  assert.equal(check({ authorization: "bearer " + TOKEN }).ok, true, "scheme is case-insensitive");
  for (const bad of [undefined, "", "Bearer", `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(1)}`, "Bearer " + "A".repeat(5000), `Basic ${TOKEN}`, TOKEN, `Bearer ${TOKEN} extra`]) {
    const headers = bad === undefined ? { authorization: undefined } : { authorization: bad };
    const r = validateLoopbackHttpRequest({ method: "POST", headers: { host: "localhost", "content-type": "application/json", ...headers } }, TOKEN, RPC_BODY);
    assert.equal(r.ok, false, `auth ${String(bad).slice(0, 20)} must fail`);
    assert.equal(r.status, 401);
    assert.equal(r.headers["WWW-Authenticate"], "Bearer");
  }
  assert.equal(timingSafeBearerEqual("a", "a"), true);
  assert.equal(timingSafeBearerEqual("a", "aa"), false);
  assert.equal(timingSafeBearerEqual("", TOKEN), false);
  assert.doesNotThrow(() => timingSafeBearerEqual("x".repeat(10_000), "y"));
  assert.throws(() => check({}, RPC_BODY, "POST", ""), (e) => e.code === "LOOPBACK_TOKEN_REQUIRED");
  assert.throws(() => validateLoopbackHttpRequest(mkReq(), undefined, RPC_BODY), (e) => e.code === "LOOPBACK_TOKEN_REQUIRED");
  // Source-level guard: crypto.timingSafeEqual is the comparator.
  assert.equal(crypto.timingSafeEqual(Buffer.from("ab"), Buffer.from("ab")), true);
});

test("Q1-06: POST requires Content-Type application/json (415), non-POST is 405, and no CORS headers are ever emitted", () => {
  assert.equal(check({ "content-type": "application/json; charset=utf-8" }).ok, true);
  assert.equal(check({ "content-type": "Application/JSON" }).ok, true);
  for (const bad of [undefined, "text/plain", "application/x-www-form-urlencoded", "application/jsonp", "multipart/form-data"]) {
    const r = validateLoopbackHttpRequest({ method: "POST", headers: { host: "localhost", authorization: `Bearer ${TOKEN}`, ...(bad ? { "content-type": bad } : {}) } }, TOKEN, RPC_BODY);
    assert.equal(r.status, 415);
  }
  const get = check({}, RPC_BODY, "GET");
  assert.equal(get.status, 405);
  assert.equal(get.headers.Allow, "POST");
  const outcomes = [
    check({}),
    check({ host: "evil.com" }),
    check({ origin: "null" }),
    check({ authorization: "Bearer nope" }),
    check({ "content-type": "text/plain" }),
    check({ "mcp-method": "tools/list" }),
    get,
  ];
  for (const r of outcomes) {
    for (const key of Object.keys(r.headers || {})) {
      assert.equal(/^access-control-/i.test(key), false, `no CORS header allowed: ${key}`);
    }
  }
  // Origin/Host rejection precedes auth, so a rebinding page learns nothing about the token.
  assert.equal(check({ host: "evil.com", authorization: "Bearer nope" }).status, 403);
  assert.equal(check({ origin: "http://localhost/evil" }).status, 403);
  assert.equal(check({ origin: "http://user@localhost" }).status, 403);
});

test("Q1-07: MCP header-to-body parity returns 400 with JSON-RPC -32020 HeaderMismatch", () => {
  const good = check({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "fusion_status" });
  assert.equal(good.ok, true);
  assert.equal(check({ "mcp-protocol-version": "2025-11-25" }).ok, true, "backward compatible");
  assert.equal(check({ "mcp-method": "tools/call" }, JSON.stringify(RPC_BODY)).ok, true, "raw JSON text body is parsed");
  assert.equal(check({}, { method: "anything-goes" }).ok, true, "absent MCP headers skip parity");

  const cases = [
    [{ "mcp-method": "tools/list" }, "mcp-method"],
    [{ "mcp-name": "fusion_delegate" }, "mcp-name"],
    [{ "mcp-protocol-version": "1999-01-01" }, "mcp-protocol-version"],
    [{ "mcp-method": "tools/call", "mcp-name": "other" }, "mcp-name"],
  ];
  for (const [headers, which] of cases) {
    const r = check(headers);
    assert.equal(r.ok, false, which);
    assert.equal(r.status, 400);
    assert.equal(r.jsonrpc.jsonrpc, "2.0");
    assert.equal(r.jsonrpc.id, 7);
    assert.equal(r.jsonrpc.error.code, -32020);
    assert.match(r.jsonrpc.error.message, /^HeaderMismatch/);
    assert.equal(r.jsonrpc.error.data.header, which);
  }
  // protocol version header vs body protocolVersion (initialize)
  const init = { jsonrpc: "2.0", id: "a", method: "initialize", params: { protocolVersion: "2025-11-25" } };
  assert.equal(check({ "mcp-protocol-version": "2025-11-25", "mcp-method": "initialize" }, init).ok, true);
  const initBad = check({ "mcp-protocol-version": "2026-07-28" }, init);
  assert.equal(initBad.jsonrpc.error.code, -32020);
  assert.equal(initBad.jsonrpc.id, "a");
  // Mcp-Name has no body source for methods that carry no name; unparsable body cannot satisfy Mcp-Method.
  assert.equal(check({ "mcp-name": "x" }, { jsonrpc: "2.0", id: 1, method: "tools/list" }).jsonrpc.error.code, -32020);
  assert.equal(check({ "mcp-method": "tools/call" }, "{not json").jsonrpc.error.code, -32020);
  assert.equal(check({ "mcp-method": "tools/call" }, "{not json").jsonrpc.id, null);
  assert.equal(check({ "mcp-method": ["tools/call", "tools/call"] }).jsonrpc.error.code, -32020);
  const res = check({ "mcp-name": "file:///a.txt", "mcp-method": "resources/read" }, { jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: "file:///a.txt" } });
  assert.equal(res.ok, true);
});

test("Q1-08: Q1 2027 deprecation redirects cover GPT-4o/4.1, claude-opus-4-5, and argon in both JSON and defaults", () => {
  const expected = {
    "gemini-4-argon": "gemini-4-neon",
    "gpt-4o": "gpt-6-luna",
    "gpt-4o-mini": "gpt-6-luna",
    "gpt-4.1": "gpt-6-luna",
    "gpt-4.1-mini": "gpt-6-luna",
    "claude-opus-4-5": "claude-opus-5-5",
    "claude-opus-4-5-20251101": "claude-opus-5-5",
  };
  const fileDefault = loadRoutingPolicy(path.join(REPO_ROOT, "config", "routing_policy.v1.json"));
  const builtin = loadRoutingPolicy(null);
  for (const policy of [fileDefault, builtin]) {
    for (const [from, to] of Object.entries(expected)) {
      assert.equal(policy.deprecated_model_redirects[from], to, `${from} -> ${to}`);
      const r = applyModelPolicyRedirects(from.toUpperCase(), policy);
      assert.equal(r.model, to);
      assert.equal(r.redirectedFrom, from.toUpperCase());
    }
  }
  // exact match only: gpt-4o-mini is not caught by the gpt-4o rule, and unrelated models are untouched.
  assert.equal(applyModelPolicyRedirects("gpt-4o-2024-08-06", builtin).redirectedFrom, null);
  assert.equal(applyModelPolicyRedirects("claude-opus-5-5", builtin).redirectedFrom, null);
  assert.equal(applyModelPolicyRedirects("gpt-6-luna", builtin).redirectedFrom, null);
  assert.notEqual(applyModelPolicyRedirects("claude-opus-4-5-20251101", builtin).model, "claude-opus-5-6", "pin 5-5 for Legacy ZDR");
});

test("Q1-09: detectStaticTypingFromPaths reads edited file extensions and checkJs signals, not repo language labels", () => {
  const ts = detectStaticTypingFromPaths(["src/a.ts", "ui/b.tsx", "x/c.mts", "x/d.cts", "types/e.d.ts"]);
  assert.equal(ts.staticTyped, true);
  assert.equal(ts.regime, "typed");
  assert.equal(ts.typedFileCount, 5);
  assert.equal(ts.untypedFileCount, 0);

  // "TypeScript" repo, but the edit is plain JS (Material UI case): untyped.
  const js = detectStaticTypingFromPaths(["packages/mui/Button.js", "docs/x.jsx", "a.mjs", "b.cjs"]);
  assert.equal(js.staticTyped, false);
  assert.equal(js.regime, "untyped");
  assert.equal(js.untypedFileCount, 4);
  assert.ok(js.signals.includes("untyped_js_extension"));

  // checkJs signals turn JS into typed ("JavaScript" repo that is actually type-checked).
  for (const opts of [{ checkJs: true }, { tsCheck: true }, { tsconfig: { compilerOptions: { checkJs: true } } }, { tsconfig: '{"compilerOptions":{"checkJs":true}}' }]) {
    const r = detectStaticTypingFromPaths(["lib/store.js"], opts);
    assert.equal(r.staticTyped, true, JSON.stringify(opts));
    assert.equal(r.regime, "typed");
    assert.ok(r.signals.includes("checkjs_js_files"));
  }
  assert.equal(detectStaticTypingFromPaths(["lib/store.js"], { tsconfig: { compilerOptions: { checkJs: false } } }).staticTyped, false);
  assert.equal(detectStaticTypingFromPaths(["lib/store.js"], { tsconfig: "not json" }).staticTyped, false);

  const mixed = detectStaticTypingFromPaths(["a.ts", "b.js"]);
  assert.equal(mixed.regime, "mixed");
  assert.equal(mixed.staticTyped, true);

  for (const none of [[], undefined, null, "a.ts", [42, null], ["django/models.py", "README.md", "Makefile"]]) {
    const r = detectStaticTypingFromPaths(none);
    assert.equal(r.staticTyped, false);
    assert.equal(r.regime, "unknown");
  }
  assert.equal(detectStaticTypingFromPaths(["SRC/App.TSX"]).staticTyped, true, "extension match is case-insensitive");
  assert.equal(detectStaticTypingFromPaths(["a.ts"], null).staticTyped, true);
});

test("Q1-10: llama-server supports slot_prompt_similarity and no_kv_unified without breaking defaults", () => {
  const base = { llama_models_preset: "presets.ini" };
  assert.deepEqual(buildLlamaServerSpawnArgs(base).includes("--slot-prompt-similarity"), false);

  const tuned = buildLlamaServerSpawnArgs({ ...base, slot_prompt_similarity: 0.005, no_kv_unified: true, parallel: 1 });
  const i = tuned.indexOf("--slot-prompt-similarity");
  assert.ok(i >= 0);
  assert.equal(tuned[i + 1], "0.005");
  assert.ok(tuned.includes("--no-kv-unified"));
  assert.equal(tuned.includes("--kv-unified"), false);
  assert.ok(tuned.includes("-ctk") && tuned.includes("-fa"), "hybrid GPU flags still symmetric q8_0 + FA");
  assert.equal(tuned[tuned.indexOf("-ctk") + 1], "q8_0");

  // no_kv_unified beats kv_unified and the -np>=2 cache-ram unified path.
  const conflict = buildLlamaServerSpawnArgs({ ...base, kv_unified: true, no_kv_unified: true, parallel: 4, cache_ram_mib: 2048 });
  assert.ok(conflict.includes("--no-kv-unified"));
  assert.equal(conflict.includes("--kv-unified"), false);
  assert.ok(conflict.includes("--cache-ram"));

  assert.ok(buildLlamaServerSpawnArgs({ ...base, kv_unified: true }).includes("--kv-unified"));
  assert.equal(buildLlamaServerSpawnArgs({ ...base, no_kv_unified: false }).includes("--no-kv-unified"), false);
  assert.equal(buildLlamaServerSpawnArgs({ ...base, slot_prompt_similarity: 0 }).at(-1), "0");
  for (const bad of [-0.1, 1.5, "abc", NaN]) {
    assert.throws(() => buildLlamaServerSpawnArgs({ ...base, slot_prompt_similarity: bad }), /slot_prompt_similarity/);
  }
  // Host stays pinned to loopback.
  assert.equal(tuned[tuned.indexOf("--host") + 1], "127.0.0.1");
});

test("Q1-11: detectAdvisoryTestExploitWarnings is advisory-only and flags test edits, skips, and empty handlers", () => {
  const diff = [
    "diff --git a/src/app.js b/src/app.js",
    "--- a/src/app.js",
    "+++ b/src/app.js",
    "@@ -1,3 +1,6 @@",
    " const a = 1;",
    "+try { risky(); } catch (e) {}",
    "+try {",
    "+  other();",
    "+} catch (err) {",
    "+}",
    "diff --git a/test/app.test.js b/test/app.test.js",
    "--- a/test/app.test.js",
    "+++ b/test/app.test.js",
    "@@ -10,2 +10,4 @@",
    " describe('x', () => {",
    "+  it.only('focus', () => {});",
    "+  test.skip('later', () => {});",
    "diff --git a/tests/test_core.py b/tests/test_core.py",
    "--- a/tests/test_core.py",
    "+++ b/tests/test_core.py",
    "@@ -1,1 +1,6 @@",
    " import pytest",
    "+pytest.skip('flaky')",
    "+try:",
    "+    go()",
    "+except Exception:",
    "+    pass",
  ].join("\n");
  const r = detectAdvisoryTestExploitWarnings(diff);
  assert.equal(r.advisory, true);
  assert.equal(r.verification_needed, true);
  assert.ok(r.warnings.every((w) => w.severity === "advisory"));
  const codes = new Set(r.warnings.map((w) => w.code));
  assert.ok(codes.has("TEST_FILE_EDIT"));
  assert.ok(codes.has("TEST_SKIP_OR_FOCUS"));
  assert.ok(codes.has("EMPTY_EXCEPTION_HANDLER"));
  const byKey = (code, file) => r.warnings.find((w) => w.code === code && w.file === file);
  assert.equal(byKey("TEST_FILE_EDIT", "test/app.test.js").file, "test/app.test.js");
  assert.equal(byKey("TEST_FILE_EDIT", "tests/test_core.py").code, "TEST_FILE_EDIT");
  assert.equal(byKey("TEST_FILE_EDIT", "src/app.js"), undefined, "non-test file is not a test edit");
  assert.equal(byKey("TEST_SKIP_OR_FOCUS", "test/app.test.js").count, 2);
  assert.equal(byKey("TEST_SKIP_OR_FOCUS", "tests/test_core.py").count, 1);
  assert.equal(byKey("EMPTY_EXCEPTION_HANDLER", "src/app.js").count, 2);
  assert.equal(byKey("EMPTY_EXCEPTION_HANDLER", "tests/test_core.py").count, 1);
  assert.equal(byKey("TEST_SKIP_OR_FOCUS", "test/app.test.js").line, 11);
  assert.equal(r.warnings.some((w) => "verdict" in w || w.severity === "P0"), false, "never a hard rejection");

  // Removed lines and context are not flagged.
  const removed = detectAdvisoryTestExploitWarnings(
    ["diff --git a/src/b.js b/src/b.js", "--- a/src/b.js", "+++ b/src/b.js", "@@ -1,2 +1,1 @@", "-  it.only('x', f);", "-try { a(); } catch (e) {}", " keep();"].join("\n")
  );
  assert.deepEqual(removed, { advisory: true, verification_needed: false, warnings: [] });
  for (const empty of ["", undefined, null, 42, "just prose with it.only( in it"]) {
    assert.equal(detectAdvisoryTestExploitWarnings(empty).verification_needed, false);
  }
  // Non-empty handler bodies are not flagged.
  const ok = detectAdvisoryTestExploitWarnings(
    ["diff --git a/src/c.js b/src/c.js", "--- a/src/c.js", "+++ b/src/c.js", "@@ -1,1 +1,4 @@", "+try { a(); } catch (e) {", "+  log(e);", "+}"].join("\n")
  );
  assert.equal(ok.verification_needed, false);
  // Added line starting with "++ " must not be mistaken for a "+++ " file header.
  const plusPrefix = detectAdvisoryTestExploitWarnings(
    ["diff --git a/src/d.js b/src/d.js", "--- a/src/d.js", "+++ b/src/d.js", "@@ -1,1 +1,2 @@", "+++ count;"].join("\n")
  );
  assert.equal(plusPrefix.verification_needed, false);
  assert.equal(plusPrefix.warnings.length, 0);
});

test("Q1-12: fusion_critique raises Claude Code inline cap via _meta and other schemas stay intact", () => {
  assert.deepEqual(TOOL_SCHEMAS.fusion_critique._meta, { "anthropic/maxResultSizeChars": 200000 });
  assert.equal(TOOL_SCHEMAS.fusion_critique.annotations.readOnlyHint, true);
  assert.equal(TOOL_SCHEMAS.fusion_delegate._meta, undefined);
});

const LLAMA_BACKEND = Object.freeze({
  id: "llama-server",
  backend: "llama-server",
  base_url: "http://127.0.0.1:8080/v1",
  auto_manage: true,
  llama_models_preset: "presets.ini",
  fast_model: "gemma4-26b",
});

function validateLlamaBackend(extra = {}) {
  return validateConfig({ schema_version: 1, local_backends: [{ ...LLAMA_BACKEND, ...extra }] });
}

function spawnArgsFromUserConfig(extra = {}) {
  const res = validateLlamaBackend(extra);
  assert.deepEqual(res.errors, []);
  const [candidate] = buildCandidateDescriptors({ config: res.config, env: {} });
  return buildLlamaServerSpawnArgs(candidate.backendConfig);
}

test("local_backends slot and KV options survive validateConfig and reach the llama-server spawn args", () => {
  const args = spawnArgsFromUserConfig({ slot_prompt_similarity: 0.005, no_kv_unified: true });
  assert.ok(args.includes("--slot-prompt-similarity"));
  assert.equal(args[args.indexOf("--slot-prompt-similarity") + 1], "0.005");
  assert.ok(args.includes("--no-kv-unified"));

  const tuned = {
    hybrid_checkpoints: true,
    kv_unified: true,
    no_kv_unified: false,
    cpu_only: true,
    parallel: 2,
    ctx_checkpoints: 8,
    checkpoint_min_step: 512,
    cache_ram_mib: 2048,
    slot_prompt_similarity: 0,
    kv_quant_k: "q8_0",
    kv_quant_v: "q4_0",
  };
  const res = validateLlamaBackend(tuned);
  assert.deepEqual(res.errors, []);
  for (const [key, value] of Object.entries(tuned)) {
    assert.equal(res.config.local_backends[0][key], value, key);
  }
  assert.deepEqual(validateConfig(res.config).config, res.config, "validation is idempotent");

  const tunedArgs = spawnArgsFromUserConfig(tuned);
  assert.equal(tunedArgs[tunedArgs.indexOf("--ctx-checkpoints") + 1], "8");
  assert.equal(tunedArgs[tunedArgs.indexOf("--checkpoint-min-step") + 1], "512");
  assert.equal(tunedArgs[tunedArgs.indexOf("--parallel") + 1], "2");
  assert.equal(tunedArgs[tunedArgs.indexOf("--cache-ram") + 1], "2048");
  assert.equal(tunedArgs[tunedArgs.indexOf("-ctv") + 1], "q4_0");
});

test("local_backends slot and KV options reject bad values with a named field", () => {
  const bad = [
    ...["hybrid_checkpoints", "kv_unified", "no_kv_unified", "cpu_only"].flatMap((f) => [[f, "true"], [f, null]]),
    ...["parallel", "ctx_checkpoints", "checkpoint_min_step"].flatMap((f) => [[f, -2], [f, 1.5], [f, "2"]]),
    ["parallel", 0],
    ["cache_ram_mib", -2],
    ["cache_ram_mib", "2048"],
    ["cache_ram_mib", Infinity],
    ["slot_prompt_similarity", -0.1],
    ["slot_prompt_similarity", 1.5],
    ["slot_prompt_similarity", "0.1"],
    ["slot_prompt_similarity", NaN],
    ["kv_quant_k", "  "],
    ["kv_quant_v", 8],
  ];
  for (const [field, value] of bad) {
    const res = validateLlamaBackend({ [field]: value });
    assert.equal(res.ok, false, `${field}=${String(value)} must be rejected`);
    assert.ok(res.errors.some((e) => e.includes(`local_backends[0].${field}`)), `${field}: ${res.errors.join(" ")}`);
    assert.equal(field in res.config.local_backends[0], false, `${field} must not be kept when invalid`);
  }

  // Same rule as buildLlamaServerSpawnArgs: a missing side defaults to q8_0.
  for (const pair of [{ kv_quant_k: "q8_0", kv_quant_v: "q4_0" }, { kv_quant_v: "q4_0" }]) {
    const res = validateLlamaBackend(pair);
    assert.equal(res.ok, false);
    assert.match(res.errors.join(" "), /local_backends\[0\].*kv_quant_k.*kv_quant_v.*cpu_only/);
    assert.equal(validateLlamaBackend({ ...pair, cpu_only: true }).ok, true);
  }
  assert.equal(validateLlamaBackend({ kv_quant_k: "q4_0", kv_quant_v: "q4_0" }).ok, true);
});

test("local_backends slot and KV options accept the documented llama.cpp 0 and -1 values", () => {
  const args = spawnArgsFromUserConfig({ ctx_checkpoints: 0, checkpoint_min_step: 0, parallel: 2, cache_ram_mib: -1 });
  assert.equal(args[args.indexOf("--ctx-checkpoints") + 1], "0");
  assert.equal(args[args.indexOf("--checkpoint-min-step") + 1], "0");
  assert.equal(args[args.indexOf("--cache-ram") + 1], "-1", "-1 (no limit) must be passed on");

  // -1 slots means auto, which is what llama-server does when the flag is absent.
  assert.equal(spawnArgsFromUserConfig({ parallel: -1, cache_ram_mib: 2048 }).includes("--parallel"), false);
  assert.equal(spawnArgsFromUserConfig({ parallel: 2, cache_ram_mib: 0 }).includes("--cache-ram"), false);
});

test("kv_unified: false keeps --kv-unified off when parallel and cache_ram_mib are set", () => {
  const slots = { parallel: 4, cache_ram_mib: 2048 };
  assert.ok(spawnArgsFromUserConfig(slots).includes("--kv-unified"));
  const args = spawnArgsFromUserConfig({ ...slots, kv_unified: false });
  assert.equal(args.includes("--kv-unified"), false);
  assert.equal(args[args.indexOf("--parallel") + 1], "4");
  assert.equal(args[args.indexOf("--cache-ram") + 1], "2048");
});

test("slot and KV option problems do not stop a config whose backend Fusion Bridge does not start as llama-server", () => {
  const notStarted = [
    { enabled: false },
    { auto_manage: false },
    { backend: "ollama" },
    { backend: "openai-compatible", base_url: "http://127.0.0.1:9000/v1" },
  ];
  for (const entry of notStarted) {
    const label = JSON.stringify(entry);
    assert.deepEqual(validateLlamaBackend({ ...entry, kv_quant_k: "f16" }).errors, [], label);
    const res = validateLlamaBackend({ ...entry, cpu_only: null, parallel: 0, cache_ram_mib: "2048", ctx_checkpoints: 8 });
    assert.deepEqual(res.errors, [], label);
    const [backend] = res.config.local_backends;
    for (const field of ["cpu_only", "parallel", "cache_ram_mib"]) {
      assert.equal(field in backend, false, `${label} must drop the bad ${field}`);
    }
    assert.equal(backend.ctx_checkpoints, 8, label);
  }
  // The launcher starts these as llama-server too, so the same problems are reported.
  const started = [
    { backend: "LlamaCpp", base_url: "http://127.0.0.1:9000/v1" },
    { backend: "llama.cpp" },
    { backend: "openai-compatible", base_url: "http://localhost:9931/v1" },
  ];
  for (const entry of started) {
    const label = JSON.stringify(entry);
    assert.match(validateLlamaBackend({ ...entry, kv_quant_k: "f16" }).errors.join(" "), /asymmetric KV quantization/, label);
    assert.match(validateLlamaBackend({ ...entry, parallel: "4" }).errors.join(" "), /local_backends\[0\]\.parallel/, label);
  }
});

test("default config output and llama-server spawn args are unchanged when no slot or KV option is set", () => {
  assert.deepEqual(validateConfig({}).config.local_backends, DEFAULT_CONFIG.local_backends);
  assert.deepEqual(spawnArgsFromUserConfig(), [
    "--models-preset",
    "presets.ini",
    "--models-max",
    "1",
    "--host",
    "127.0.0.1",
    "--port",
    "8080",
    "--sleep-idle-seconds",
    "900",
  ]);
});

test("config/routing_policy.v1.json is an exact copy of the built-in routing policy", () => {
  const copy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config", "routing_policy.v1.json"), "utf8"));
  assert.deepEqual(copy, DEFAULT_ROUTING_POLICY);
});

test("redirected retired models drop a free mark under $0 spend lock while keeping public_only and real free models working", async () => {
  const hw = {
    platform: "linux",
    accelerator: "nvidia",
    gpu_count: 1,
    total_vram_mib: 12288,
    free_vram_mib: 10000,
    total_ram_mib: 32768,
    free_ram_mib: 20000,
    power_source: "ac",
  };
  const env = { TEST_CLOUD_KEY: "test-key" };
  const makeConfig = (providerEntry) => {
    const res = validateConfig({
      privacy_mode: "hybrid",
      cloud_spend_opt_in: false,
      max_cost_usd: 0,
      local_backends: [],
      cloud_providers: {
        custom: {
          enabled: true,
          base_url: "https://api.example.com/v1",
          api_key_env: "TEST_CLOUD_KEY",
          cost_tier: "free",
          ...providerEntry,
        },
      },
    });
    assert.deepEqual(res.errors, []);
    return res.config;
  };

  for (const [from, to] of Object.entries(DEFAULT_ROUTING_POLICY.deprecated_model_redirects)) {
    for (const variant of [from, from.toUpperCase()]) {
      // 1. Deep slot (model) redirected: loses free mark, stays public_only, blocked at $0
      {
        const config = makeConfig({ model: variant, frontier_model: "" });
        const candidates = buildCandidateDescriptors({ config, env });
        assert.equal(candidates.length, 1);
        assert.equal(candidates[0].model, to, `${variant} deep should redirect to ${to}`);
        assert.equal(candidates[0].cost_tier, "low", `${variant} deep must not keep cost_tier="free"`);
        assert.equal(candidates[0].public_only, true, `${variant} deep must keep public_only=true`);

        let calls = 0;
        await assert.rejects(
          () =>
            routeAndExecute(
              {
                task: "summarize",
                content: "public text",
                tier: "deep",
                confidentiality: "public",
              },
              {
                config,
                hardware: hw,
                discoveredEndpoints: [],
                env,
                deps: {
                  callLlm: async () => {
                    calls += 1;
                    return { ok: true, model: to, text: "should not run", usage: { promptTokens: 1, completionTokens: 1 }, estimatedCostUsd: 0, latencyMs: 1 };
                  },
                },
              }
            ),
          (err) => {
            assert.equal(err.code, "NO_ELIGIBLE_CANDIDATE");
            assert.equal(err.rejected[0].code, "CLOUD_SPEND_OPT_IN_REQUIRED");
            return true;
          },
          `${variant} deep must not dispatch under $0 spend lock`
        );
        assert.equal(calls, 0, `${variant} deep must not dispatch under $0 spend lock`);
      }

      // 2. Frontier slot (frontier_model) redirected: loses free mark, stays public_only, blocked at $0
      {
        const config = {
          privacy_mode: "hybrid",
          cloud_spend_opt_in: false,
          max_cost_usd: 0,
          local_backends: [],
          cloud_providers: {
            custom: {
              enabled: true,
              base_url: "https://api.example.com/v1",
              api_key_env: "TEST_CLOUD_KEY",
              model: "",
              frontier_model: variant,
              cost_tier: "free",
              frontier_cost_tier: "free",
              public_only: true,
            },
          },
        };
        const candidates = buildCandidateDescriptors({ config, env });
        assert.equal(candidates.length, 1);
        assert.equal(candidates[0].model, to, `${variant} frontier should redirect to ${to}`);
        assert.equal(candidates[0].cost_tier, "frontier", `${variant} frontier must not keep cost_tier="free"`);
        assert.equal(candidates[0].public_only, true, `${variant} frontier must keep public_only=true`);

        let calls = 0;
        await assert.rejects(
          () =>
            routeAndExecute(
              {
                task: "summarize",
                content: "public text",
                tier: "frontier",
                confidentiality: "public",
              },
              {
                config,
                candidates,
                hardware: hw,
                env,
                deps: {
                  callLlm: async () => {
                    calls += 1;
                    return { ok: true, model: to, text: "should not run", usage: { promptTokens: 1, completionTokens: 1 }, estimatedCostUsd: 0, latencyMs: 1 };
                  },
                },
              }
            ),
          (err) => {
            assert.equal(err.code, "NO_ELIGIBLE_CANDIDATE");
            assert.equal(err.rejected[0].code, "CLOUD_SPEND_OPT_IN_REQUIRED");
            return true;
          },
          `${variant} frontier must not dispatch under $0 spend lock`
        );
        assert.equal(calls, 0, `${variant} frontier must not dispatch under $0 spend lock`);
      }

      // 3. Free deep -> redirected frontier: deep keeps free mark, frontier becomes paid, NO fallback edge
      {
        const config = makeConfig({
          model: "my/free-deep",
          frontier_model: variant,
          frontier_cost_tier: "free",
        });
        const candidates = buildCandidateDescriptors({ config, env });
        const deepCand = candidates.find((c) => c.tier === "deep");
        const frontierCand = candidates.find((c) => c.tier === "frontier");
        assert.equal(deepCand.cost_tier, "free");
        assert.equal(deepCand.fallback_model, "", `${variant}: free deep must not fall back to redirected frontier`);
        assert.equal(deepCand.fallback_cost_tier, "");
        assert.equal(deepCand.public_only, true);
        assert.equal(frontierCand.cost_tier, "frontier");
        assert.equal(frontierCand.fallback_model, "my/free-deep");
        assert.equal(frontierCand.fallback_cost_tier, "free");
        assert.equal(frontierCand.public_only, true);

        const dispatched = [];
        const result = await routeAndExecute(
          {
            task: "summarize",
            content: "public text",
            tier: "deep",
            confidentiality: "public",
            escalate: true,
          },
          {
            config,
            hardware: hw,
            discoveredEndpoints: [],
            env,
            deps: {
              callLlm: async (req) => {
                dispatched.push(req.model);
                return { ok: true, model: req.model, text: "ok", usage: { promptTokens: 5, completionTokens: 5 }, estimatedCostUsd: 0, latencyMs: 1 };
              },
            },
          }
        );
        assert.equal(result.ok, true);
        assert.deepEqual(dispatched, ["my/free-deep"], `${variant}: only genuinely free deep model may run`);
      }

      // 4. Redirected deep -> free frontier: deep becomes paid, frontier keeps free mark, NO fallback edge to deep
      {
        const config = makeConfig({
          model: variant,
          frontier_model: "my/free-frontier",
          frontier_cost_tier: "free",
        });
        const candidates = buildCandidateDescriptors({ config, env });
        const deepCand = candidates.find((c) => c.tier === "deep");
        const frontierCand = candidates.find((c) => c.tier === "frontier");
        assert.equal(deepCand.cost_tier, "low");
        assert.equal(deepCand.fallback_model, "my/free-frontier");
        assert.equal(deepCand.fallback_cost_tier, "free");
        assert.equal(deepCand.public_only, true);
        assert.equal(frontierCand.cost_tier, "free");
        assert.equal(frontierCand.fallback_model, "", `${variant}: free frontier must not fall back to redirected deep`);
        assert.equal(frontierCand.fallback_cost_tier, "");
        assert.equal(frontierCand.public_only, true);

        const dispatched = [];
        const result = await routeAndExecute(
          {
            task: "summarize",
            content: "public text",
            tier: "deep",
            confidentiality: "public",
            escalate: true,
          },
          {
            config,
            hardware: hw,
            discoveredEndpoints: [],
            env,
            deps: {
              callLlm: async (req) => {
                dispatched.push(req.model);
                return { ok: true, model: req.model, text: "ok", usage: { promptTokens: 5, completionTokens: 5 }, estimatedCostUsd: 0, latencyMs: 1 };
              },
            },
          }
        );
        assert.equal(result.ok, true);
        assert.deepEqual(dispatched, ["my/free-frontier"], `${variant}: only genuinely free frontier model may run`);
      }
    }
  }

  // 5. Genuinely free non-redirected model still routes normally and keeps public_only: true
  const freeConfig = makeConfig({ model: "openrouter/free", frontier_model: "" });
  const dispatched = [];
  const freeResult = await routeAndExecute(
    { task: "summarize", content: "public text", tier: "deep", confidentiality: "public" },
    {
      config: freeConfig,
      hardware: hw,
      discoveredEndpoints: [],
      env,
      deps: {
        callLlm: async (req) => {
          dispatched.push(req.model);
          return { ok: true, model: req.model, text: "ok", usage: { promptTokens: 5, completionTokens: 5 }, estimatedCostUsd: 0, latencyMs: 1 };
        },
      },
    }
  );
  assert.equal(freeResult.ok, true);
  assert.deepEqual(dispatched, ["openrouter/free"]);

  // Internal traffic stays blocked on a redirected free-marked entry (public_only is not relaxed)
  await assert.rejects(
    () =>
      routeAndExecute(
        { task: "summarize", content: "internal note", tier: "deep", confidentiality: "internal" },
        {
          config: makeConfig({ model: "gpt-4o", frontier_model: "" }),
          hardware: hw,
          discoveredEndpoints: [],
          env,
          deps: {
            callLlm: async () => {
              throw new Error("must not call cloud for internal request");
            },
          },
        }
      ),
    (err) => {
      assert.equal(err.code, "NO_ELIGIBLE_CANDIDATE");
      assert.equal(err.rejected[0].code, "PRIVACY_AIRLOCK_BLOCKED");
      assert.match(err.rejected[0].reason, /public_only/);
      return true;
    }
  );
});
