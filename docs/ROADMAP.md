# Fusion Bridge: Zero-Dependency Improvement Roadmap

> **Status:** Implemented in v2.1+ (Phases 1-4 shipped with zero runtime dependencies).

This roadmap captures what `fusion-bridge` can adopt from comparable MCP routers and local-offload tools (`pal-mcp-server`, `offload-mcp-server`, `local-llm-delegation-mcp`, `jev-style`, and HTTP gateway routers) while preserving what makes `fusion-bridge` distinct: **zero runtime dependencies, deterministic Layer-1 safety, and hardware-aware local-first execution.**

---

## 1. Design Invariants (Non-Negotiable)

Every improvement in this roadmap must preserve these core constraints:

1. **Zero Runtime Dependencies (`dependencies: {}`):** Pure Node.js 18+ ESM using standard library modules only. No Python, `uv`, or third-party npm packages in production.
2. **Local-First `$0.00` Default:** Unconfigured installs stay in `local-only` mode with `max_cost_usd: 0.0` and never silently egress prompts or spend paid credits.
3. **Layer-1 Safety in Deterministic Code:** Secret redaction, privacy airlock, SSRF/redirect blocking, path traversal guards, and budget caps execute in Node.js before any network or model dispatch (never delegated to an LLM).
4. **Backward Compatibility (`schema_version: 1`):** Existing `~/.config/fusion-bridge/config.json` files must continue validating without breaking changes. One agreed exception: a bad value in the `llama-server` options (`parallel`, `kv_quant_k`, and the others in `docs/configuration.md`), or `kv_quant_k` and `kv_quant_v` values that do not match without `cpu_only: true`, stops the config from loading, on entries that Fusion Bridge starts itself. No release up to v2.4.1 used these keys, and the error names the field.
5. **MCP-Only `stdio` Surface:** `fusion-bridge` remains an on-demand `stdio` MCP server, not a resident HTTP daemon.

---

## 2. Lessons from Comparable Tools

| Reference Tool | Useful Pattern | What `fusion-bridge` Adopts | What We Leave Behind |
| :--- | :--- | :--- | :--- |
| **`pal-mcp-server`** *(formerly `zen-mcp-server`)* | Continuation handles across turns; file/context deduplication | Session-scoped ephemeral in-memory `continuation_id` with monotonic `confidentiality` ratcheting + redacted/secret-ratcheted history; deterministic exact-path and duplicate `diff --git` hunk deduplication in `pack.mjs` before budget truncation | Python/`uv` runtime requirement; 10+ overlapping tool schemas; delegating safety/budgets to external wrappers |
| **`offload-mcp-server` / `local-llm-delegation-mcp`** | Reading heavy files/logs directly inside the worker so raw text never bloats the frontier host context | Guarded `file_paths` input on `fusion_delegate` and `fusion_critique`, validated via `validateLocalFilePath` (`path_guard.mjs`, which enforces `isSensitiveFilePath` and blocks `.ssh`/`.gnupg`/`.aws`) plus file-count, byte-size, and binary/null-byte limits, merged before `fusion_critique` anchor verification | LiteLLM proxy dependency; unredacted file forwarding |
| **`jev-style`** | Local telemetry-informed routing decisions | Combining structural request signals with rolling in-memory reliability counters inside `createLedger()` (once `refused` / `parse_fallback` outcomes are recorded) for `tier: "auto"`, avoiding synchronous `ledger.jsonl` re-reads on the hot path | Extra local classifier model hop that adds latency and VRAM contention |
| **`claude-code-router` / LiteLLM / Bifrost** | Fast `429` transport failover and `Retry-After` respect | 1-hit `HTTP 429` cooldowns in a dedicated `(backend_id, model)` rate-limit map (preserving backward-compatible backend-level `circuit_breakers`), `Retry-After` parsing, and same-locality, non-paid-crossing transport failover when `escalate: false` | Localhost HTTP/SSE proxy daemon (DNS-rebinding surface, local credential-broker risk, SSE/tool-call translation bloat) |

---

## 3. Phased Improvement Plan

> The "Problem" paragraphs below describe `fusion-bridge` before v2.1. Phases 1 to 4 have shipped, so they are kept as background, not as a list of current defects.

### Phase 1 - Safety & Transport Hardening (Highest Priority)

**Problem:** Today, `fusion-bridge` conflates network egress with paid spend, misses bare `nvapi-` / `gsk_` tokens in redaction, forwards uninspected images to cloud endpoints when `hybrid` mode is active, and trips its 60-second circuit breaker only after 3 consecutive failures keyed by `backend_id` alone.

1. **Data-Retention vs. Price Airlock (`config_schema.mjs`, `airlock.mjs`, `capability_router.mjs`, `llm_client.mjs`):**
   - Allow optional `cost_tier: "free" | "low" | "frontier"`, `public_only: boolean` (defaulting to `true` when `cost_tier === "free"` and `false` for paid `"low"`/`"frontier"` providers so existing paid-cloud assertions in `test/safety.test.mjs` remain green), and preserve `context_window` / `frontier_context_window` in `validateCloudProviders` (`src/contracts/config_schema.mjs`).
   - Update `buildCandidateDescriptors` (`src/router/capability_router.mjs:142-179`) to propagate configured `cost_tier` and `public_only` onto cloud candidates rather than hardcoding `"low"` / `"frontier"` (when `frontier_model` is also configured on a `cost_tier: "free"` provider, propagate `public_only` and support `frontier_cost_tier ?? cost_tier`).
   - Specify the `evaluateAirlock` (`src/safety/airlock.mjs:110`) contract:
     - `public_only: true` cloud backends are hard-blocked unless `confidentiality === "public"` and `privacy_mode !== "local-only"` (`code: "PRIVACY_AIRLOCK_BLOCKED"`), keeping default `"internal"` workspace code strictly on local hardware or paid ZDR APIs.
     - Separate **egress opt-in** from **paid spend opt-in**: free cloud requests (`costTier === "free"` and `estimatedCostUsd === 0`) are permitted when `privacy_mode` is `"hybrid"` or `"cloud"` on an explicitly `enabled: true` provider (subject to `public_only` and `secretDetected` gates) without requiring `cloud_spend_opt_in: true` or `max_cost_usd > 0`; any paid request (`costTier !== "free"` or `estimatedCostUsd > 0`) still requires `cloud_spend_opt_in: true` and `max_cost_usd` headroom.
   - Fix `isPaidRequest` (`src/providers/llm_client.mjs:641`) and `isPaidCandidate` (`src/router/capability_router.mjs:690`) to check `costTier !== "free"` rather than `locality === "cloud" || costTier !== "free"`.
2. **Redaction & Screenshot Egress Guard (`config_schema.mjs`, `redact.mjs`, `airlock.mjs`, `capability_router.mjs`, `llm_client.mjs`, `doctor.mjs`):**
   - Add bare `nvapi-` (NVIDIA NIM) and `gsk_` (Groq) token patterns to `redactSensitiveContent` (`src/safety/redact.mjs`) and cover them in `src/cli/doctor.mjs` offline synthetic redaction checks.
   - Add `allow_cloud_images: false` to `DEFAULT_CONFIG` and `validateConfig` (`src/contracts/config_schema.mjs`).
   - Enforce uninspected cloud image-egress blocking in `evaluateAirlock` (`src/safety/airlock.mjs`, via `hasImages: boolean`) and `filterEligibleCandidates` (`src/router/capability_router.mjs:270`) - **not** inside `normalizeImageAttachments` - blocking cloud candidates before dispatch whenever `hasImages && block_cloud_on_secret && confidentiality !== "public" && !allow_cloud_images` so routing cleanly falls back to local vision models without tripping circuit breakers.
   - Harden `normalizeImageAttachments` (`src/providers/llm_client.mjs:159-181`) to decode and verify `hasValidImageMagicBytes` on inline base64 `img.data` inputs (matching the `img.path` check).
3. **Backward-Compatible `(backend_id, model)` `429` / `Retry-After` Cooldown & Safe Transport Failover (`llm_client.mjs`, `ledger.mjs`, `capability_router.mjs`):**
   - Pass `res.headers` to `createHttpError` (`src/providers/llm_client.mjs:245-251`) from all 4 provider transports (`callOpenAICompatible`, `callAnthropic`, `callGemini`, `callOllamaNative`), parse `Retry-After` in both delta-seconds and HTTP-date formats (`err.retryAfterMs`), and forward `http_status` / `retry_after_ms` to `ledger.recordEvent`.
   - Keep `createLedger` (`src/observability/ledger.mjs`) 100% backward-compatible with `isCircuitOpen(backendId, now = Date.now())` (where `now` is the 2nd positional argument) and `scorecard.circuit_breakers[backendId]` (`test/router.test.mjs:158-193`) by retaining the 3-failure backend circuit map and adding a separate `(backend_id, model)` rate-limit cooldown map that trips immediately on the **first** `HTTP 429` (clamped between 15s and 300s, honoring `Retry-After`).
   - Constrain transport failover (`429`, `502`/`503`, timeout) when `escalate: false`: only fail over across already-eligible peers of the **same `locality` and non-increasing `cost_tier` (never crossing `free` -> paid or `local` -> `cloud`)**, re-checking live cooldown state inside the `routeAndExecute` dispatch loop (`src/router/capability_router.mjs:431-458, 625`).

**Verification:** Unit and adversarial tests in `test/safety.test.mjs`, `test/router.test.mjs`, and `test/adversarial.test.mjs`, plus `npm run doctor:offline`.

---

### Phase 2 - Laptop & Machine Awareness (Core Differentiator)

**Problem:** `fusion-bridge` probes static GPU VRAM and utilization on every call, does not adapt to laptop power/thermal state, does not check per-model VRAM footprints or residency before selecting candidates, and only checks `free_ram_mib` on `cpu-only` hosts (`src/discovery/hardware.mjs:520-532`).

1. **Cached AC/Battery & Thermal Downshifting (`hardware.mjs`, `config_schema.mjs`, `local_manager.mjs`, `capability_router.mjs`):**
   - Add a 5-10 s in-memory TTL cache to `probeHardware` (`src/discovery/hardware.mjs`), bypassed when `options.refresh === true` (`fusion_status { refresh: true }`) or when custom test mocks (`execImpl` / `osMod`) are passed, so `routeAndExecute` (`src/router/capability_router.mjs:534`) avoids ~400-800 ms Windows subprocess overhead on every call.
   - Query power state via OS-native, zero-dependency commands: Windows PowerShell `Get-CimInstance -ClassName Win32_Battery` (avoiding deprecated `wmic`), macOS `pmset -g batt`, and Linux `/sys/class/power_supply/*/status`, degrading gracefully to `power_source: "unknown"` on command errors so strict `execImpl` mocks in `test/discovery.test.mjs` continue passing.
   - Append `temperature.gpu` (`5` columns) to the `nvidia-smi` CSV query while keeping `parseNvidiaSmiCsv` tolerant of `4`-column fixtures (`temperature_c: null`).
   - Add optional laptop guard settings in `config_schema.mjs`: `on_battery_policy` (`"allow" | "fast_only" | "prefer_cloud" | "block_local"`, where `"prefer_cloud"` only reorders already airlock-eligible candidates and never overrides `local-only`, `confidential`, `secretDetected`, or spend gates), `max_gpu_temp_c`, and `battery_idle_stop_ms`; pass the effective idle timeout from `capability_router.mjs` into `localManager.withManagedBackend` (`src/providers/local_manager.mjs:562`) and Ollama `keep_alive` (`src/router/capability_router.mjs:761`).
2. **Resident-Aware VRAM Fit & Discrete-GPU RAM Floor (`endpoints.mjs`, `hardware.mjs`, `capability_router.mjs`):**
   - Discover per-model footprint and residency in `src/discovery/endpoints.mjs` via Ollama `/api/tags` (`size`) + `/api/ps` (`size_vram` for loaded models - not `/api/show`, which lacks live VRAM), `llama-models.ini`, or explicit config `vram_mib`.
   - Distinguish **server reachable** from **target model resident in VRAM** inside `checkHardwareHeadroom` (`src/discovery/hardware.mjs:472-576`) and `filterEligibleCandidates` (`src/router/capability_router.mjs`): preserve existing `serverAlreadyHot: true` behavior when `requiredVramMib` is unspecified (`test/discovery.test.mjs:186-189`), always enforce static fit (`requiredVramMib <= total_vram_mib`), and enforce live `free_vram_mib >= requiredVramMib` whenever the target model is not currently resident in VRAM.
   - Enforce a minimum `free_ram_mib` floor on **discrete-GPU** (`unified_memory === false`) and `cpu-only` hosts to prevent GGUF memory-mapped swap freezes on 16-32 GB laptops, while skipping `os.freemem()` (`free_ram_mib`) on Apple Silicon (`unified_memory === true`) where `vm_stat`-derived `free_vram_mib` already tracks unified memory accurately.

**Verification:** Mocked cross-OS unit tests in `test/discovery.test.mjs` and `test/router.test.mjs` covering TTL cache behavior, battery downshift, high-temperature throttling, resident-aware VRAM-fit filtering, and discrete-GPU low-RAM protection.

---

### Phase 3 - Context Economy & Direct Local File Offload

**Problem:** Today, callers must paste file contents or logs into `content` or `context`, consuming the primary frontier agent's context window before `fusion-bridge` even sees the payload.

1. **Guarded `file_paths` Offload (`tool_schemas.mjs`, `path_guard.mjs`, `delegate.mjs`, `critique.mjs`):**
   - Add optional `file_paths: string[]` (`maxItems: 32`) to `fusion_delegate` and `fusion_critique` schemas (`src/contracts/tool_schemas.mjs`). Relax `fusion_critique` so `content` may be omitted only when `file_paths` is non-empty (enforced in `validateToolArguments`; update strict schema tests in `test/contracts.test.mjs`). `fusion_fanout` omits `file_paths` in v2.1.
   - Validate every entry through `validateLocalFilePath` (`src/safety/path_guard.mjs`, defaulting `allowedRoots` to `[process.cwd()]` and relying on its built-in `isSensitiveFilePath` + `.ssh`/`.gnupg`/`.aws` checks), adding per-file byte limits, aggregate byte limits, and binary/null-byte rejection to prevent heap exhaustion.
   - Read, redact, and merge `file_paths` blocks into the effective `content` artifact **before** `runCritiqueTool` runs `routeAndExecute`, `applyAnchorGatingToParsed`, and `arbitrateCritiques` (`src/tools/critique.mjs:358, 509, 593`) so P0 findings citing offloaded files pass anchor verification instead of being downgraded to P1.
2. **Pre-Budget Exact Path & Diff Header Deduplication (`pack.mjs`):**
   - Execute deduplication **before** the `totalLen <= maxChars` early return in `packRequestContext` (`src/router/pack.mjs:226`), scoped strictly to exact duplicate resolved paths in `file_paths` and identical duplicate `diff --git` file hunks (never dropping a git diff hunk against a raw post-state file or vice versa, which destroys delta context).

**Verification:** Unit tests in `test/tools.test.mjs`, `test/contracts.test.mjs`, `test/safety.test.mjs`, and `test/router.test.mjs` verifying path-traversal, `.env`/`.pem`, binary, and byte-cap rejection on `file_paths`, `fusion_critique` anchor preservation, and pre-budget deduplication.

---

### Phase 4 - Token-Proportional Savings, Ephemeral Continuity & Structural Difficulty Grading

**Problem:** `ledger.mjs` credits a flat `$0.03` savings per call regardless of token volume (`src/observability/ledger.mjs:7`), follow-up turns cannot reference prior bounded state without re-sending everything, and when `tier: "auto"`, `fusion-bridge` always starts at `fast` (`src/router/capability_router.mjs:346`) unless payload size triggers `applyContextFloorGuard`.

1. **Token-Proportional Ledger Savings (`capability_router.mjs`, `ledger.mjs`):**
   - Pass `prompt_tokens` and `completion_tokens` (`res.usage`, falling back to character-based token estimation when a local backend reports `0`) from `routeAndExecute` (`src/router/capability_router.mjs:812, 839`) into `ledger.recordEvent`.
   - Compute token-proportional frontier baseline savings when token counts are provided while keeping `FRONTIER_BASELINE_COST_PER_CALL_USD = 0.03` (`src/observability/ledger.mjs:7`) as the fallback when token fields are absent so existing ledger tests remain green.
2. **Session-Scoped Ephemeral `continuation_id` (`server.mjs`, `tool_schemas.mjs`, `delegate.mjs`, `critique.mjs`):**
   - Store a bounded RAM-only LRU/TTL map on `createMcpServer` runtime (`src/mcp/server.mjs` - never a module-level singleton, cleared on process exit, capped by max turns and total characters), return `continuation_id` in responses, and fail explicitly on unknown or expired IDs.
   - Flatten bounded prior turns into `context` (reusing `wrapUntrustedContent` + `packRequestContext` without changing `callLlm` provider signatures).
   - Enforce **monotonic `confidentiality` ratcheting** (`public -> internal -> confidential -> local_only`, rejecting downgrades) and **secret-history isolation** (store only redacted history and permanently ratchet `secretDetected: true` on the handle if any turn triggers secret detection, preventing Turn-1 local secrets from leaking to cloud on Turn 2).
3. **Deterministic Structural Difficulty Grading (`difficulty.mjs`, `ledger.mjs`, `tool_schemas.mjs`):**
   - Add a pure, deterministic classifier used **only when `tier === "auto"`** (never overriding explicit caller `tier`, and primarily benefiting `fusion_delegate` since `fusion_critique` defaults to `tier = "deep"`).
   - Score non-spoofable structural signals - payload token ratio (extending `applyContextFloorGuard`), multi-file diff count, strict constraint/acceptance criteria count, and multimodal attachment presence - never inspecting untrusted diff body text for keywords (prevents prompt-driven routing manipulation), and surface `routing_reason` in `buildProvenanceEnvelope` (`src/contracts/tool_schemas.mjs`).
   - Log explicit `refused` / `parse_fallback` outcomes in `ledger.recordEvent` and maintain rolling in-memory stats inside `createLedger()` (never calling synchronous `readEntries()` on the hot routing path); gate telemetry-based tier promotion behind a minimum sample threshold once outcome logging is active.

**Verification:** Deterministic unit tests in `test/router.test.mjs` and `test/tools.test.mjs` covering token-proportional scorecard math, `continuation_id` confidentiality ratcheting and secret-history isolation, and explicit-tier precedence.

---

### After v2.1

Shipped in v2.3.0 (see `CHANGELOG.md` for the full list):

- Model deprecation redirects and the `claude-haiku-5-5` 100,000-token ceiling (built into `src/router/routing_policy.mjs`, with a readable copy in `config/routing_policy.v1.json`).
- `slot_prompt_similarity` and `no_kv_unified` in the `llama-server` launch builder, alongside matching `q8_0` KV cache types. Setting them in `config.json` needs v2.5.0 or newer.
- A loopback-only HTTP request guard (`src/safety/loopback_http.mjs`). The server itself still runs over `stdio` only.
- `fusion_critique` warnings when a diff edits tests, skips them, or swallows exceptions (advisory only), an `UNVERIFIED_ANCHOR` tag on findings whose evidence and location do not match the reviewed content, and a larger inline result hint for Claude Code.
- In cloud `fusion_fanout` critiques, every item after the first sends Gemini cache control `OFF`. `gemini-4-hydrogen` thinking is limited to `MEDIUM` or `LOW`.

Shipped in v2.5.0:

- **Deterministic `file_paths` block ordering:** `loadGuardedFilePaths` (`src/safety/path_guard.mjs`) sorts `=== File: ... ===` blocks generated from `file_paths` by `displayPath` while leaving caller-supplied `content` text and diff order verbatim.
- **Escalation scoring wired into `tier: "auto"`:** `scoreZoneTUEscalation` and `detectStaticTypingFromPaths` (`src/router/difficulty.mjs`) run inside `gradeRequestDifficulty` for `tier: "auto"` routing (clamping untrusted content cues in Zone-U to `[0.0, 0.45]` and adding `0.35` bias for 2+ edited `.ts` files), alongside `local_runaway_token_ceilings` and `config.json` `no_qwen`.
- **New dashboard layout:** four pages (Today, Models & GPU, Runs & Critiques, Safety & Policy) and controls that write a chat request for you to review.
- **Setup commands:** `fusion-bridge services list`, `enable`, and `disable`, and an `--offline` option for `fusion-bridge init --host opencode`.
- **`roles` in `config.json`:** choose the preferred model for `fast`, `deep`, `critique`, and `fallback` work.
- **`doctor` checks:** `llama-models.ini` presets and an existing OpenCode config.
- **Images in `fusion_fanout`:** `delegate` items accept `images`.
- **`magnitude` local backend:** off until you enable it.

Still open (later work, deferred from v2.5.0):

- **Host output limits:** since v2.6.0, replies to Antigravity are limited to 8,000 bytes and longer answers are saved to a file. Other hosts get the whole answer unless you set `max_inline_reply_bytes`. Replies are not paged. Since v2.5.0, `fusion_fanout` warns when its combined reply is longer than 8,000 characters, but it does not cut the reply. Limits for other hosts need confirmed client names and byte limits first.
- **Cache-adjusted threshold routing and per-repo estimator wiring:** `computeCacheAdjustedThreshold` (`tier_cost_ratios`, `cache_multipliers`, `default_horizon_k`, `provider_cache_ttl_ms`, `cacheWarm`, `ttlRemainingMs`, `horizonK`), `stackTraceDepth`, `trajectoryShift`, `tsconfig` / `checkJs`, `createRepoDifficultyEstimator` (`repoKey`, `estimator_defaults`), per-repo `repo_model_policies`, `packTailRolePrefix`, and `clampClaudeOpusEffort` (`opus_5_6_default_effort` / `opus_5_6_max_effort`) are not exposed by MCP tools. `createRepoDifficultyEstimator` (`repoKey`), `stackTraceDepth`, `trajectoryShift`, and `tsconfig` / `checkJs` remain in `src/router/difficulty.mjs` but have no tool or config setting. Of these, only `trajectoryShift` is used today: `tier: "auto"` works it out from the results of calls since the server started (at least 5 calls to the same model). The other items in this list (`computeCacheAdjustedThreshold`, `repo_model_policies`, `packTailRolePrefix`, and `clampClaudeOpusEffort`) were removed from v2.5.0 until tool wiring and telemetry are designed.

---

## 4. Explicit Non-Goals

To avoid diluting `fusion-bridge`'s security model and maintainability, the following are explicitly out of scope:

- **Runtime npm dependencies:** `dependencies` in `package.json` stays `{}`.
- **Hardcoded `:free` cloud model catalogs:** Free promotional model slugs rotate every 2-8 weeks; users who want free cloud endpoints configure their own `base_url` and `model` (e.g., `openrouter/free`) in `config.json`.
- **Loopback OpenAI-compatible HTTP/SSE proxy daemon:** Running a local HTTP proxy introduces DNS-rebinding and local credential-broker risks, requires multi-thousand-line SSE + `tool_calls` translation, and bypasses MCP `confidentiality` and provenance contracts.
- **LLM-in-the-loop prompt difficulty grader:** Calling a model just to pick another model doubles latency and wastes rate-limit quota.

---

## 5. Implementation Order & Effort Sizing

| Phase | Primary Files Touched | Approx. Scope | Primary Verification |
| :--- | :--- | :--- | :--- |
| **Phase 1: Safety & `429` Transport** | `config_schema.mjs`, `airlock.mjs`, `redact.mjs`, `llm_client.mjs`, `ledger.mjs`, `capability_router.mjs`, `doctor.mjs` | ~180-240 LOC + tests | `npm test`, `npm run doctor:offline` |
| **Phase 3 + 4.1: `file_paths`, Dedup & Token Savings** | `tool_schemas.mjs`, `path_guard.mjs`, `delegate.mjs`, `critique.mjs`, `pack.mjs`, `capability_router.mjs`, `ledger.mjs` | ~160-220 LOC + tests | `node --test test/tools.test.mjs test/contracts.test.mjs test/safety.test.mjs` |
| **Phase 2: Laptop & VRAM Fit** | `hardware.mjs`, `endpoints.mjs`, `local_manager.mjs`, `config_schema.mjs`, `capability_router.mjs` | ~220-280 LOC + tests | `node --test test/discovery.test.mjs test/router.test.mjs` |
| **Phase 4.2 + 4.3: Continuity & Difficulty Grading** | `server.mjs`, `tool_schemas.mjs`, `delegate.mjs`, `critique.mjs`, `difficulty.mjs` (new), `capability_router.mjs`, `ledger.mjs` | ~220-280 LOC + tests | `npm test`, `node --test test/pack_install.test.mjs` |
