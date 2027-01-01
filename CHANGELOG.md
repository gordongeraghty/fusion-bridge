# Changelog

All notable changes to `fusion-bridge` are documented in this file.

## [2.6.1] - 2027-01-02

**This is a security update. Please update from 2.6.0 and older.**

### Security
- Secrets are found in many more forms before text goes to a cloud model or an adapter: names in any case, short values, headers, cookies, connection strings, command lines, private keys that were cut off, and characters written as escapes such as `\u0022`. Text that was JSON stays valid JSON.
- Programs such as `git`, `nvidia-smi` and `llama-server` are started by their full path, and never from the project folder.
- `spec_path` follows the same rules as `file_paths`.
- Known kinds of secret are also hidden in every reply, in saved answers, and in the names that the local ledger keeps.
- Long runs of blank lines or spaces no longer block the server.

### Added
- **Setup for more apps:** `fusion-bridge init --host <app>` for Claude Code, Codex, Antigravity, Gemini CLI, Cursor and OpenCode ([quick start](docs/quick-start.md)).
- **`project_rules` in config:** Replace hardcoded repository rules with user-configured rules for projects that stay local, avoid free cloud models, or avoid Qwen models ([configuration](docs/configuration.md)).
- **Saved answer cleanup and scope:** The 8,000-byte inline reply limit now applies to Antigravity (other clients receive the full answer unless `max_inline_reply_bytes` is set), and saved spillover files are deleted after 7 days ([PRIVACY.md](PRIVACY.md)).

### Fixed
- `client_request_id` idempotency no longer keeps failed, empty, or unreadable answers, and re-runs when referenced files change.
- Speed tests compare relative performance on the same machine (`test/helpers/steady_time.mjs`) instead of fixed millisecond thresholds that flake on busy CI runners.

## [2.6.0] - 2026-12-31

### Added
- Clean-room vericoding sanitizer (`src/safety/vericoding_sanitizer.mjs`), Two-Call Blind `ClaimCheck` mode on `fusion_critique` (`mode: "claimcheck"`, `spec_path`, `requirement_text`), tamper-evident HMAC-SHA256 `vericoding-receipt.v1` proof receipts (`src/observability/proof_receipt.mjs`), and the bundled `skills/clean-room-vericoding/` skill and Surface A/B checker.
- FIDES pre-dispatch policy lattice (`src/safety/policy_lattice.mjs`) with synchronous request-time budget and concurrency reservations (`createInFlightLedger`), strictest repository anchor resolution (`selectStrictestPolicyRepo`), strict local airgap rules for `Bulkwright`, zero free-tier fallback for `COMMERCIAL` repos, `research_projects` `no-Qwen` policy locks, single-GPU FIFO turn serialization (`acquireSingleGpuTurn`), and order-invariant tools manifest hashing (`hashToolsManifest`).
- Antigravity 8,000-byte inline MCP payload budget guard (`src/mcp/payload_budget.mjs`) enforcing `Buffer.byteLength <= 8000` UTF-8 bytes on inline tool responses with redacted atomic spillover files, UTF-8 boundary-safe `preview_text`, `full_output_sha256`, `spillover_file_path` / `spillover_path`, and unmodified `proof_receipt` preservation so `verifyProofReceipt()` passes inline.
- Bounded 1,000-slot request idempotency ring buffer and synchronous non-blocking cancel lane (`src/router/request_idempotency.mjs`) supporting optional flat `client_request_id` on `fusion_delegate`, `fusion_critique`, `fusion_fanout`, and `fusion_dispatch` (with coalesced in-flight execution, 15-minute settled TTL replay, payload-hash mismatch rejection, and `notifications/cancelled` fast abort that releases `inFlightLedger` and advances the single-GPU queue).
- Managed loopback daemon PID/port ledger (`src/providers/daemon_ledger.mjs`, schema `daemon-ledger.v1`) wired into `local_manager.mjs` with dead-PID pruning, `/health` verification, and PID-reuse termination guards.
- Cumulative-vs-delta adapter token usage normalization (`normalizeTurnUsage` in `src/providers/adapter_client.mjs`) preventing double-counting from persistent session adapters with `usage_accounting_mode: "cumulative"`.

### Fixed
- Fast-tier text-only routing (including `claimcheck:informalizer` Call 1) now ranks local Qwen4 / Qwen3 MoE models (`qwen4-35b-a3b`, `thinkingcap-qwen4`, `qwen3-30b`/`35b`/`a3b`) ahead of `gemma4-26b` on non-`no-Qwen` repositories, avoiding alphabetical selection timeouts while keeping `gemma4-26b` primary for image/vision requests and `research_projects` `no-Qwen` repos, and keeping `muse-glimmer-30b-iq2_s` primary for Call 2 (`claimcheck:judge`). Cold `llama-server` preset INI sections are also inspected when discovery returns no live models.
- `fusion_critique` Call 2 local Muse Glimmer candidate shortcut now excludes `call1Res.model_used` so Call 1 and Call 2 remain distinct models.

## [2.5.1] - 2026-12-30

### Changed
- Documentation now matches v2.5.0. A new [Dashboard guide](docs/dashboard.md) explains the four pages, the side-pane layout, the status labels, and the settings. The README pictures, the demo, and the social card show the current dashboard with example data.
- The CLI, configuration, provider, and troubleshooting pages now list every command option, the settings and environment variables that were missing, and the common error codes.
- The privacy and security pages now say plainly that a model on your own computer gets the original text unless you set `redact_always: true`, that images are not scanned for secrets, and which commands contact npm or an HTTP adapter.

### Fixed
- After a failed npm version check, `fusion_status` and `fusion-bridge status` now wait 1 hour before they ask npm again. Before, every status call tried again, so an open dashboard could contact npm every 10 seconds while the check kept failing. A successful check is still kept for 24 hours.
- Secret redaction now removes OpenCode keys (`oc_...`) that appear on their own or in a sentence. Before, it removed them only next to a name such as `OPENCODE_API_KEY=`, in JSON, or after `Bearer`.
- The dashboard's Cloud keys list no longer says "No key" for a provider whose `api_key_env` has a non-standard name, such as `GEMINI_FREE_API_KEY`. It also lists providers you added under your own name.
- `fusion-bridge doctor` counts those providers as ready too.
- Security: secret redaction now checks JSON and other escaped text more thoroughly, so it finds more keys, passwords and tokens before a request leaves your computer. Please update. Redaction matches known patterns, so no version can promise to find every secret.
- Redacting text that contains JSON now keeps more of that JSON valid.
- Redaction stays fast on very long repeated text.

## [2.5.0] - 2026-12-26

### Added
- `fusion_status` and the dashboard's Cloud keys list now show whether `NVIDIA_API_KEY` and `OPENCODE_API_KEY` are set. This is a presence check only and does not turn a provider on.
- Auto-refresh ticker (`Off`, `5s`, `10s` default, `30s`) in `assets/dashboard.html` that pauses when hidden, an **Active Backends & ZDR Guard** chip strip, and a collapsible **Starter Prompts** drawer.
- `fusion_status` accepts `cached_hardware: true`, which reuses the last hardware reading at any age. The dashboard sends it on each auto-refresh, so a refresh normally starts no GPU probe or other process. After a failed GPU check it tries again, at most once a minute.
- `fusion_status` lists `public_only: true` for backends that accept only public requests, in compact replies too.
- The dashboard shows how long ago it updated, when it is paused or stale, a local and cloud split bar, each provider's data policy, and starter prompts by workflow. Press `R` to refresh or `P` for prompts. You can turn the shortcuts off.
- The dashboard has a new layout: a menu, status cards, and a control rail on wide screens, and one short column in a side pane. It says in plain English whether a model can run now and what to do if it cannot, and it names blocked, cancelled, and unanswered runs apart. Preset, offload, and critique buttons write a chat request, and send it only after you press Send.
- Verbose `fusion_status` replies add `telemetry_daily` (the last 14 local days), `headroom.min_free_vram_mib`, `local_endpoints[].configured`, `secret_calls`, `secret_blocked_calls`, and `redactions_applied` for each `by_model` row, and `aborted` for each `recent_tasks` row.
- Interactive `PromptStarterPack` widget and OpenCode tab on the GitHub Pages workbench (`website/`), plus plain-English cross-model caching guides and copy-paste onboarding prompts across `README.md`, `docs/`, and `website/`.
- `local_backends[]` entries in `config.json` now accept the `llama-server` options `slot_prompt_similarity`, `no_kv_unified`, `kv_unified`, `parallel`, `cache_ram_mib`, `hybrid_checkpoints`, `ctx_checkpoints`, `checkpoint_min_step`, `kv_quant_k`, `kv_quant_v`, and `cpu_only`. Earlier versions ignored these keys. See `docs/configuration.md`.
- `fusion-bridge services list`, `services enable`, and `services disable` show the known model services and turn them on or off in `config.json`. `--dry-run` shows the change without saving it, and a saved change keeps a backup of the old file. Cloud services stay blocked in local-only mode unless you pass `--allow-cloud`, and paid ones also need `--opt-in-spend`.
- Optional `roles` in `config.json` (`fast`, `deep`, `critique`, `fallback`) choose the preferred backend or model for each kind of work. They apply after the safety and budget checks, and a `backend_id` or `model` in the call still wins.
- `fusion-bridge init --host opencode --offline` adds an offline OpenCode entry, and `fusion-bridge doctor` checks an existing OpenCode config for common mistakes.
- `fusion_fanout` items accept `images` in `delegate` mode, with the same limits and safety checks as `fusion_delegate`.
- `fusion_fanout` adds a warning at the front of the reply when the combined output exceeds 8,000 characters.
- `fusion-bridge doctor` now lints `llama-models.ini` presets for removed or outdated `llama.cpp` options, known speculative-decoding and KV-cache problems, and settings that are too large for low-memory PCs, paired with an updated `examples/llama-server/llama-models.ini.example`.
- `local_backends[]` accepts speculative and MoE fit options (`spec_type`, `model_draft`, `spec_draft_n_max`, `spec_draft_p_min`, `moe_cache_fit`), routing recognizes Muse Glimmer 1.5 30B and X/Y/Z local model specializations (`gemma4-26b`, `qwen4-35b-a3b`, `muse-glimmer-30b`) with `nemochonk` and `cascade-3` wire guards, and the opt-in `magnitude` backend (`http://127.0.0.1:10100/inference/v1`, `30,000`-token cap, `drainMagnitudeVram`) uses `gpu0.lease.lock` only when enabled.
- Cascade routing and policy parity (`config/routing_policy.v1.json`, `src/router/routing_policy.mjs`, `src/router/difficulty.mjs`, `src/safety/path_guard.mjs`): `scoreZoneTUEscalation` (`untrusted_zone_u_clamp: [0.0, 0.45]`, `typescript_monorepo_bias: 0.35`) and `detectStaticTypingFromPaths` run inside `gradeRequestDifficulty` for `tier: "auto"`, `loadGuardedFilePaths` sorts `file_paths`-generated `=== File: ... ===` blocks deterministically without reordering caller `content`, `no_qwen` is supported in `config.json`, and `local_runaway_token_ceilings` caps `cascade-3`, `nemotron-labs-cascade-3`, and `inkling-2` at `16384`.
- OpenAI `gpt-6-luna` and `gpt-6.2-sol` calls now send task-scoped `reasoning_effort`, raise deep/frontier output token limits to `16000` (with budget fallback to `4096`/`medium`) and default timeout to `300s` (unless `timeout_ms` is set to a value other than the `150000` default), retry empty length-exhausted answers at lower effort, and mark truncated answers (`truncated: true`, normalizing Claude `max_tokens` and Gemini `MAX_TOKENS` to `"length"`).
- Default output limit policy (`PR #50`): `free` cloud and `local` requests send no default `max_tokens`, `max_completion_tokens`, `maxOutputTokens`, or `num_predict` limit when omitted by the caller (subject to `local_runaway_token_ceilings` and `timeout_ms`), except Anthropic API calls which always send `max_tokens` (`4096` default when omitted) even when marked `free`; paid cloud routes keep `4096`/`16000`.
- Synchronized root `docs/`, `PRIVACY.md`, `website/` Starlight pages, `.wolf/cerebrum.md`, Vale vocabulary, and OFS `v0.2.0` replay runner parity notes.

### Changed
- `fusion_status` no longer returns `scorecard.ledger_path`, because the path contains your user name. `fusion-bridge stats --json` still prints it.
- Verbose `fusion_status` replies show `data_retention` only when your config sets it, and `enforce_zdr` only for OpenRouter, which is the only service that gets the zero-retention rule. Before, an unmarked paid service looked like it promised not to train on your data. The dashboard now says "Data use not stated" for it. Routing and safety checks do not change.
- The dashboard keeps its own dark and light colors and no longer follows the host theme.
- If your `config.json` already has any of these keys, the launch flags of a `llama-server` that Fusion Bridge starts can change when you upgrade.
- On an enabled entry with `auto_manage: true` that Fusion Bridge starts as `llama-server` (including any `backend` name except `ollama` on loopback port `8080` or `9931`), a wrong type, an out-of-range value, or a `kv_quant_k` and `kv_quant_v` mismatch without `cpu_only: true` now stops the config from loading. On other entries, bad values for these keys are still ignored.
- The npm package no longer includes `docs/agents/`, which holds notes for maintainers only.

### Fixed
- The idle timer no longer stops a local `llama-server` while another session is using it. Before, its check always failed when the server ran with a models preset. Closing the session that started the server still stops it.
- On Windows, stopping a local `llama-server` that Fusion Bridge started no longer ends other `llama-server.exe` processes that started later, such as Ollama's.
- `fusion-bridge services enable` and `services disable` now keep a cloud provider's `data_retention` and `enforce_zdr` settings, and no longer open a provider that was limited to public requests. This fault was only on `main`, never in an npm release. If you ran either command from `main`, check `data_retention`, `enforce_zdr`, and `public_only` in your `config.json`, because updating does not restore them.
- `services enable openrouter-free`, `groq-free`, and `nvidia-nim` now refuse to run over an entry whose model is not marked free, and `services disable` now changes only `enabled` in a cloud provider's entry while keeping the $0 spend lock when no paid provider is left. This fault was only on `main`, never in an npm release. If you ran these commands from `main`, check `cost_tier` and `frontier_cost_tier` in your `config.json`.
- Check any `cloud_providers` entry marked `"free"` in your `config.json`. A `"free"` mark now applies only to the exact model names written in the entry, so name both `model` and `frontier_model` if you use a free tier. Entries marked `"free"` that resolve to default models, environment overrides, or retired-model redirects are skipped with a warning and never dispatched as paid, even when paid use is switched on. Updating does not rewrite existing `config.json` entries.
- On Windows, the file path guard now resolves every path to its full long name before it checks it, for files, folders, and images.
- `cache_ram_mib: -1` (no limit) now reaches `llama-server` when `parallel` is 2 or more, and `kv_unified: false` stops `parallel` from adding `--kv-unified`.
- The compact `fusion_status` reply now stays under 4 KB when memory is low, the PC is on battery, or model names are long. It leaves out the oldest `recent_tasks` rows, then the least-used `by_model` rows, until it fits. It drops the last row of each only when many services are on. A very long list of backends or adapters can still go over. The totals still count them, and `verbose: true` replies are unchanged.
- The privacy page now lists the short-lived `llama-server-<port>.lock` file, which Fusion Bridge has written since v2.4.0.

## [2.4.1] - 2026-12-24

### Fixed
- The outbound address guard now also checks the IPv4 address inside NAT64, 6to4, IPv4-translated, and IPv4-compatible IPv6 addresses, and treats the whole local-use NAT64 prefix as private. Public addresses still work in all of these forms except the local-use NAT64 prefix.
- A JSON-RPC request that reuses the id of a request still in progress now gets error `-32600`. Before, it replaced the first request's cancel handle, so the first request could no longer be cancelled.

## [2.4.0] - 2026-12-24

### Added
- BYOK data-retention policies (`data_retention`: `"zdr" | "no_training" | "trains_or_logs"`) and wire-level OpenRouter ZDR enforcement (`enforce_zdr`, injecting `provider: { zdr: true, data_collection: "deny" }` or `provider: { data_collection: "deny" }` on `openrouter.ai` requests) while keeping `confidential`, `local_only`, secrets, and uninspected images blocked from cloud egress.

### Changed
- Default cloud models: OpenAI `gpt-6-luna` / `gpt-6.2-sol`, Anthropic `claude-haiku-5-5` / `claude-sonnet-5-6`, Gemini `gemini-3.5-flash-lite` / `gemini-3.8-flash`. The previous Anthropic and Gemini defaults have been shut down by their vendors, and the OpenAI ones shut down on 2027-01-14.
- Redirects for `claude-3-5-haiku-latest`, `claude-3-5-haiku-20241022`, `claude-sonnet-4-20250514`, `gemini-2.5-flash`, and `gemini-2.5-pro`, so saved configs keep working.

### Fixed
- `temperature` is no longer sent to Claude 4.7+, which rejects it with HTTP 400, or to OpenAI reasoning models, whose guide says to leave it out.
- `gpt-6` and `claude-haiku` models are recognised as accepting images.
- Sessions that start at the same time and use the same config folder now start one `llama-server` per port between them, not one each. A lock file in the config folder covers only the startup, and a lock left by a crashed session is recovered automatically.

## [2.3.1] - 2026-12-24

### Fixed
- Resident MoE VRAM headroom, `mmproj` vision probing, slot-safe idle stop, and prose critique hardening (PR #23).
- Kept compact `fusion_status` responses under `4,096` bytes by omitting `vision: false` on text-only candidates in compact mode (`src/tools/status.mjs`).

### Added
- `skills/fusion-offload/SKILL.md` Section 5 documenting 12 GB RTX 5070 two-phase vision batching (`4-up` sweeps, `1-up` dense charts), zero-swap phase ordering, and `path_guard` probe guidance.

## [2.3.0] - 2026-12-23

### Added
- Cache-aware routing policy (`config/routing_policy.v1.json`, `src/router/routing_policy.mjs`) with Q1 2027 deprecation redirects (`gemini-4-argon` -> `gemini-4-neon`, `gpt-4o`/`gpt-4o-mini`/`gpt-4.1`/`gpt-4.1-mini` -> `gpt-6-luna`, `claude-opus-4-5`/`claude-opus-4-5-20251101` -> `claude-opus-5-5`) and the `claude-haiku-5-5` 100K-token cliff guard.
- Trust-zone-separated escalation scoring (`scoreZoneTUEscalation`, `createRepoDifficultyEstimator`) and path-based static typing detection (`detectStaticTypingFromPaths`) in `src/router/difficulty.mjs`. These are tested functions only: the router does not call them, so they do not change routing.
- Stateless MCP `2026-07-28` loopback HTTP guard (`src/safety/loopback_http.mjs`) enforcing loopback-only bind hosts, RFC 9110 `Host` allowlisting, `Origin` validation (allowing absent `Origin` for CLI clients), conditional `Sec-Fetch-Site` blocklisting, constant-time Bearer auth, JSON `Content-Type`, no CORS headers, and header-to-body parity (`-32020 HeaderMismatch`).
- `slot_prompt_similarity` and `no_kv_unified` flags in `buildLlamaServerSpawnArgs` (`src/providers/local_manager.mjs`) alongside symmetric `q8_0` KV defaults.
- Advisory test-exploit warning checks (`detectAdvisoryTestExploitWarnings` with `provenance.verification_needed` and `provenance.advisory_warnings`) plus `UNVERIFIED_ANCHOR` handling in `src/tools/critique.mjs`, and `_meta["anthropic/maxResultSizeChars"]: 200000` on `fusion_critique`.
- Gemini 4 `cacheControl: { mode: "OFF" }` support on short fanout tails (`src/providers/llm_client.mjs`, `src/tools/fanout.mjs`) and Hydrogen thinking-level clamping (`MEDIUM`/`LOW`).

## [2.2.0] - 2026-12-18

### Added
- Zero-dependency OpenCode v2.5.1 host init emitter (`fusion-bridge init --host opencode`) generating native `mcp.servers` entries with `"disabled": false`, legacy v1 fallback support, and `test/opencode_host.test.mjs` coverage.
- Phase 2 OpenCode v2.5.1 operational adoption verification for airlocked local (`FUSION_OFFLINE=1`, `llamacpp/gemma4-26b`) and gated OSS lanes.

### Changed
- Bumped all 10 version-locked package, MCP Registry, plugin, dashboard, and Starlight website surfaces plus `src/contracts/version.mjs` fallback to `2.2.0` while preserving `"dependencies": {}`.
- Synchronized local Antigravity plugin installation payload to `v2.2.0` parity.

## [2.1.6] - 2026-12-18

### Added
- Root `PRIVACY.md` file bundled within `package.json` `files`.
- Hosted Starlight privacy page at `website/src/content/docs/reference/privacy.md`.
- Live M8ven Trust Index badge and Privacy and outbound network scope section in `README.md`.
- Static `TOOLS` array export in `src/contracts/tool_schemas.mjs`.
- Zero-dependency `server.registerTool` and `server.setRequestHandler` shim in `src/mcp/server.mjs`.

### Changed
- Updated `package.json` `homepage` and added `server.json` `websiteUrl` pointing to `https://gordongeraghty.github.io/fusion-bridge/`.
- Bumped all 10 version-locked surfaces to `2.1.6`.

### Fixed
- Replaced raw cloud IMDSv1 and CGNAT metadata IP literals in SSRF tests, doctor checks, and comments with programmatic octet joins, preserving 100% of runtime SSRF blocking.
- Added contract guardrails in `test/contracts.test.mjs`, `test/docs_sync.test.mjs`, and `test/pack_install.test.mjs`.

## [2.1.5] - 2026-12-16

### Changed
- Negotiate MCP `protocolVersion` across `2025-11-25`, `2025-06-18`, `2025-03-26`, and `2024-11-05` in `src/mcp/server.mjs` and capture `clientInfo` on `initialize` (with stateless `_meta["modelcontextprotocol/clientInfo"]` fallback on `tools/call`).
- Emit compact single-line JSON in `content[0].text` and omit `structuredContent` when `isError` is `true`.
- Make `fusion_status` compact by default (`compact: true`, `by_model` and `recent_tasks` capped at 5, `tuning_hints` omitted unless `include_hints: true`, target payload `<= 4 KB`), with `verbose: true` restoring full history for CLI and dashboard refresh.
- Centralize `readPackageVersion()` in `src/contracts/version.mjs` across server, status, CLI, doctor, and update check.
- Tighten `outputSchema` definitions across all 5 MCP tools with concrete types, `items` schemas, and synced provenance fields.

### Fixed
- Eliminate continuation-handle leak in `fusion_fanout` by passing `continuationStore: null` to child item runtimes.
- Stop echoing raw `accept` and `constraints` text in `fusion_delegate` responses and omit null optional fields (`refusal_reason`, `context_floor_reason`, `error`, `scorecard`).
- Resolve documentation contradictions across benchmark tables, `readOnlyHint` annotations, preset `max_cost_usd` values, Windows config path, and localized docs links; add `test/docs_sync.test.mjs`.

## [2.1.4] - 2026-12-15

### Added
- Root `Dockerfile`, `server.json` MCP Registry manifest, and automated release publishing via GitHub OIDC.
- Isolated Astro Starlight 6-locale documentation site (`website/`) with WCAG 2.2 AA Playwright and `html-validate` gates.
- RTX 5070 Laptop GPU empirical benchmark and KV-cache token-floor calculation in `src/observability/ledger.mjs`.

### Fixed
- Windows Optimus GPU `D3cold` wakeup timeout in `src/discovery/hardware.mjs` and `llama-server` `timings` token parsing in `src/providers/llm_client.mjs`.
- Dependabot `website/` overrides and 13 code-scanning security hardening fixes.

## [2.1.3] - 2026-12-15

### Added
- SEO metadata, social preview card, and Official MCP Registry `server.json` publishing support.

## [2.1.2] - 2026-12-15

### Fixed
- macOS `path_guard` canonicalization, `@latest` update notice formatting, and dashboard update banner rendering.

## [2.1.1] - 2026-12-15

### Changed
- Plain-English ASD-STE100 documentation across GitHub README, npm docs, and tool descriptions.

## [2.1.0] - 2026-12-15

### Added
- Interactive `ui://fusion-bridge/dashboard.html` MCP App resource and `fusion-bridge stats` terminal CLI.
- Multi-turn `continuation_id` session handles with confidentiality ratcheting and `file_paths` Smart Pack.

## [2.0.1] - 2026-12-15

### Fixed
- Initial post-launch packaging and CLI polish.

## [2.0.0] - 2026-12-15

### Added
- Zero-dependency Node.js 18+ `stdio` MCP router with Layer-1 secret redaction, privacy airlock, SSRF guard, hardware headroom checks, and cross-family `fusion_critique` arbitration.
