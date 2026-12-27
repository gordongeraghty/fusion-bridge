# Fusion Bridge: Architecture Specification

> **Status:** Describes the shipped design as of v2.5.0 (see [`docs/SECURITY_AND_PORTABILITY.md`](SECURITY_AND_PORTABILITY.md) for the `G1`–`G12` security and portability audit).

## 1. Mission & Core Workflows

**`fusion-bridge`** is a free, open-source, **host- and model-family-agnostic** task, critique, and compute routing bridge built as a zero-dependency Node.js 18+ local `stdio` MCP server (`npx -y fusion-bridge@latest`).

It runs **100% locally on the user's machine** (`$0.00` developer hosting) and works across any MCP-compatible host (Antigravity, Claude Code, Cursor, Windsurf, Codex, OpenCode, etc.) and any local or cloud model family.

### Four Primary Workflows
1. **Budget Developer Routing:** Achieve frontier-grade quality at a fraction of the cost/quota by routing routine work to `$0.00` local or low-cost models and escalating only when needed.
2. **Long-Running Research Bridging:** Seamlessly bridge local hardware (`$0.00` API usage) with cloud frontier sessions or external GPU compute backends (Colab, Kaggle, Modal, RunPod, Slurm, custom scripts) without hardcoding any vendor.
3. **Cross-Model Critique (`/cross-critique`):** Anti-hallucination second opinions across distinct model families using adversarial refutation lenses and evidence-backed verdicts.
4. **Everyday Subtask Auto-Offload:** Automatically peel off bounded subtasks (drafting, extraction, log triage, summarization, image/screenshot inspection) from the primary frontier agent to local or cheaper tiers.

---

## 2. Architecture Overview

`fusion-bridge` uses a **thin unified MCP gateway** over a **decoupled routing core**:

- **Zero-Dependency Core Engine (`src/`):** Pure Node.js 18+ ESM modules with zero runtime npm dependencies. Handles auto-discovery, Layer-1 safety/hardware gates, capability matching, escalation ladders, structured arbitration, and local savings observability.
- **Local `stdio` MCP Server (`bin/fusion-bridge.mjs`):** Exposes the core MCP tools over `stdio` JSON-RPC with clean cancellation (`notifications/cancelled`) and progress handling.
- **Pluggable Language-Agnostic Compute Adapters:** External compute routers or hardware probes (written in Python, Bash, Go, Node, etc.) plug in via `~/.config/fusion-bridge/config.json` using a simple **CLI JSON (`stdin` -> `stdout`)** or **HTTP JSON** contract (`probe`, `route`, `dispatch`). Core never imports cloud SDKs or Python packages.

---

## 3. Auto-Discovery, Optional Onboarding, and Two-Layer Policy Spine

`fusion-bridge` never assumes the user's OS, GPU, installed models, or cloud accounts.

### A. Cross-Platform Auto-Discovery (Zero-Config Safe Default)
On startup and on `fusion_status` calls, `fusion-bridge` probes the host safely:
- **Hardware & OS:** Detects OS (`win32`, `darwin`, `linux`), CPU/RAM, and GPU headroom across **NVIDIA** (`nvidia-smi`), **Apple Silicon** (unified memory via `sysctl`), **AMD** (`rocm-smi`), or graceful **`cpu-only`** fallback.
- **Local Inference Servers:** Probes standard loopback endpoints (`llama-server :8080`, `ollama :11434` including `/api/tags` and `/api/show`, `lm-studio :1234`, `vllm :8000`) to discover installed models, context limits, and vision/tool capabilities. The `magnitude` backend (`:10100`) is off until you enable it.
- **Cloud Provider Keys (Presence-Only):** Checks whether standard environment variables (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `NVIDIA_API_KEY`, `OPENCODE_API_KEY`) are set without ever logging or exposing values.
- **Safe Unconfigured Default:** If a user skips onboarding completely, `fusion-bridge` defaults to **`$0.00` local-first mode** and never silently spends paid API keys.

### B. Optional Re-Runnable Onboarding (`npx fusion-bridge init`)
- Scans the machine, displays discovered hardware/models/keys, asks 2–3 concise questions (preset, cloud spend consent, custom endpoints/adapters), and writes `~/.config/fusion-bridge/config.json`.
- Completely optional and re-runnable at any time (for VMs, hardware upgrades, or custom setups).
- `fusion-bridge init --host opencode` writes the MCP entry for OpenCode. Add `--dry-run` to see it first.
- `fusion-bridge services list`, `services enable`, and `services disable` show 11 known model services and turn them on or off in `config.json`. In local-only mode, a cloud service cannot be used until you enable it with `--allow-cloud`. A paid service also needs `--opt-in-spend`, which sets a `$0.50` cap if you have none. Use `--max-cost-usd` to choose another cap.

### C. Layer 1 — Hard Deterministic Code Gates (Never Delegated to an LLM)
Layer 1 enforces non-negotiable trust and safety boundaries in deterministic code before any dispatch:
1. **Expanded Secret Redaction (`G3`, `G12`):** Strips `.env*` diffs, private keys, DB connection URIs, JWTs (`eyJ...`), Stripe (`sk_live_`), Slack (`xoxb-`), Hugging Face (`hf_`), OpenAI (`sk-...`), GitHub (`ghp_`/`github_pat_`), AWS (`AKIA...`), Google (`AIza...`), and Bearer tokens before any external egress. Also strips Anthropic (`sk-ant-`), NVIDIA (`nvapi-`), and Groq (`gsk_`) keys. By default, if any secret is found, no cloud model gets the request, not even a redacted copy (`block_cloud_on_secret: true`). Confidential markers block the cloud too. Local models get the original text unless `redact_always` is `true`.
2. **Privacy Airlock:** Workloads marked `local_only` or `confidential` never leave loopback (`127.0.0.1` / `localhost` / `::1`).
3. **Hard Budget Caps:** Enforces `max_cost_usd` (`0.0` by default) and blocks paid providers unless explicitly opted in.
4. **Cross-OS Hardware & VRAM Guards (`G6`):** Checks live free VRAM/unified memory and GPU utilization before dispatching local inference or parallel fan-outs.
5. **SSRF & Redirect Protection (`G7`):** Validates *all* base URLs (both local and remote; HTTPS required for non-loopback) and sets `redirect: "error"` on every `fetch()` call.
6. **Two-Way Indirect Prompt-Injection Fencing (`G8`):** Wraps untrusted diffs/inputs in randomized boundary tags and sanitizes external model responses and HTTP error bodies before returning to the host agent.
7. **Path-Traversal Guard:** Resolves and restricts any local file/image path arguments to approved workspace/user boundaries.
8. **Protocol & Queue Resilience (`G9`, `G11`):** Prevents negative-cache poisoning on `AbortError`, bounds concurrent/queued requests, and strictly validates MCP `inputSchema` arguments.

### D. Layer 2 — User Profile & Presets (`~/.config/fusion-bridge/config.json`)
- Stored outside the npm package directory with `schema_version: 1` for backwards-compatible upgrades.
- Ships 4 starter presets:
  - `local-only` (`$0.00`, air-gapped local inference only)
  - `budget-hybrid` (local-first with controlled escalation to cheap/frontier cloud)
  - `cloud-multi-model` (for GPU-less machines routing across cloud APIs)
  - `research-multicloud` (enables plugged-in CLI/HTTP compute adapters)
- Users may add custom presets, local models, custom OpenAI-compatible/Anthropic/Gemini endpoints, and compute adapters. Optional advisory routing operates **strictly inside** the Layer-1 eligible candidate set.

---

## 4. Multimodal-Agnostic Capability Schema

Every discovered or configured backend carries a normalized capability descriptor:
- `modalities`: e.g., `["text"]`, `["text", "image"]`, `["compute"]`
- `locality`: `"local" | "cloud" | "adapter"`
- `cost_tier`: `"free" | "low" | "frontier"`
- `tier`: `"fast" | "deep" | "frontier" | "compute"`
- `context_window`: integer token limit
- `vram_mib`: optional estimated footprint

**Native Scope:** `text` and `image` (guarded local file path or base64 + `mimeType`) are built into core on Day 1. Specialized modalities (`audio`, `video`, `pdf` pipelines, remote GPU `compute`) extend cleanly via adapters without changing the router contract.

---

## 5. MCP Tool Surface & Fable-Hardened Mechanics

`fusion-bridge` exposes **4 core MCP tools + 1 adapter-activated tool**:

1. **`fusion_status`**
   - Reports live discovered hardware, local/cloud backends, capabilities, headroom, active preset, and savings for this session, the last 7 days, and all time. The default reply is short (normally under 4 KB, but a long list of backends or adapters can go over). Pass `verbose: true` to add the **Savings & Health Scorecard** with circuit-breaker state, daily totals, and read-only tuning hints.
2. **`fusion_delegate`**
   - Primary workhorse for bounded subtask offload (`text` + `image`).
   - Supports self-contained contract fields (`accept`, `constraints`, `refuse_if_uncertain`), **small-tier context-floor guard** (bumps up a tier *before* dispatch if payload exceeds safe window), smart context packing (`G4`), and optional **`escalate: true`** cheap-first ladder with a hard retry cap (`max_escalations: 2`).
3. **`fusion_critique`**
   - Cross-family anti-hallucination verifier supporting distinct adversarial **refutation lenses** (`correctness`, `security`, `hallucination`, `scope_drift`).
   - Enforces structured JSON output (`VERIFIED` / `VERIFIED_WITH_CAVEATS` / `REFUTED` + evidence/citations per finding) and built-in arbitration (`G1`, `G2`, `G5`, `G10`).
4. **`fusion_fanout`**
   - Dispatches parallel multi-lens critiques or batch subtasks in a single MCP call.
   - Runs items in parallel when `privacy_mode` is `"cloud"` or the host has several GPUs. Otherwise it runs them one at a time to prevent OOM.
5. **`fusion_dispatch`** *(Adapter-Activated)*
   - Routes heavy/async research & compute jobs through plugged-in CLI/HTTP compute adapters.
   - Only registered in `tools/list` when at least one compute adapter is configured.

### Provenance Envelope
Every tool response includes structured provenance metadata (`backend_used`, `tier`, `escalated`, `redactions_applied`, `verification_needed: true`) so the host agent treats delegated outputs as claims to verify rather than blind truth. A universal **`AGENTS.md`** guide teaches any host when and how to offload safely.

---

## 6. High-Leverage Extras & Explicit Non-Goals

### Included in Core
1. **Local-Only Savings & Health Ledger:** Append-only local JSONL ledger in the user config directory tracking outcomes, estimated savings, secrets caught, short-term circuit-breakers (auto-cooling endpoints after consecutive failures), and read-only tuning hints. Zero remote telemetry.
2. **Built-in Safety Self-Test (`npx fusion-bridge doctor`):** A 15-second live verification on any unknown machine that tests synthetic secret redaction, privacy airlock enforcement, structured JSON parsing, local model reachability, and configured adapters.
3. **Community Adapter & Recipe Templates:** Clean templates in `adapters/examples/` and `recipes/` plus `.github/CONTRIBUTING.md` so contributors can add adapters (Modal, RunPod, Colab, Kaggle, Slurm) and workflow skills without touching core.

### Explicit Non-Goals
- **No autonomous self-rewriting:** `fusion-bridge` never silently mutates user presets, routing weights, or prompts.
- **No hosted cloud service:** `$0.00` hosting; all execution runs on the user's machine.
- **No localhost HTTP proxy:** The routing engine stays cleanly decoupled from MCP so an optional proxy could be layered on later only if users request it.

---

## 7. Distribution, Seamless Updates & Repo Portability

- **Single Public Repository:** One standalone `fusion-bridge` repo serves both personal workstations (via local `~/.config/fusion-bridge/config.json`) and public users.
- **Seamless Updates:**
  - **Default (Auto-Updating):** `npx -y fusion-bridge@latest` in MCP configs automatically pulls the latest release on client restart.
  - **Pinned / Offline Opt-Out:** `npm i -g fusion-bridge` pins an exact version with zero friction. A cached, non-blocking update check in `fusion_status` (at most once every 24 hours after a success, or 1 hour after a failure) is automatically disabled in offline/`local-only` air-gap mode.
  - **Automated CI/Release:** GitHub Actions runs `node --test` and `doctor` checks on PRs and publishes to npm on version tags.
- **Cross-Platform Packaging:**
  - `bin/fusion-bridge.mjs` is the entry point and `src/` holds the code. `scripts/fusion_bridge_mcp.mjs` stays only for older configs.
  - The agents and skills run on Windows, macOS, and Linux and need no other plugin.
  - Manifests ship for Antigravity (`plugin.json`, `mcp_config.json`), Claude Code (`.claude-plugin/`), npm (`package.json`), and the MCP Registry (`server.json`). The `llama-server` example is in `examples/llama-server/`.

---

## 8. Cross-Model Caching & Context Economy

A host agent sends its whole conversation to the model again on every turn, so a file that stays out of it saves tokens on every later turn.

- **Frontier prefix-cache protection:** Passing `file_paths` to `fusion_delegate` or `fusion_critique` keeps raw files and logs out of the primary agent prompt window, lowering replay cost across long multi-turn sessions.
- **Local `llama-server` KV-cache reuse:** `config.json` configures `slot_prompt_similarity`, `cache_ram_mib`, `kv_unified` / `no_kv_unified`, checkpoints, and symmetric `q8_0` KV cache types. A per-port `start_lock` ensures concurrent sessions share one warm server instead of racing to spawn duplicates.
- **Cloud cache hygiene:** Secondary Gemini fanout items send `cacheControl: "OFF"`, `claude-haiku-5-5` is guarded against inputs above `100,000` tokens, and `ledger.mjs` applies a KV-cache token floor (`Math.max(prompt_tokens, Math.ceil(offloaded_file_bytes / 4))`) so cached local delta counts never underreport savings.
- **BYOK ZDR & live telemetry:** Cloud providers declare `data_retention` (`"zdr" | "no_training" | "trains_or_logs"`), OpenRouter enforces wire-level `provider: { zdr: true, data_collection: "deny" }`, and `ui://fusion-bridge/dashboard.html` refreshes itself every 10 seconds by default. Each refresh sends `refresh: false` and `cached_hardware: true`, so it reuses the last hardware reading and normally starts no processes. After a failed GPU check it tries again, at most once a minute. The **Refresh** button, the **Test** button for a local server, and routed tasks take a new reading. Auto-refresh pauses while the dashboard is hidden.

---

## 9. `G1`–`G12` Hardening Traceability Matrix

| Gap ID | Summary | Target Component | Ticket |
| :--- | :--- | :--- | :--- |
| `G1` | Adaptive local-first routing vs. static broadcast | `src/router/` capability & tier routing | `T03` |
| `G2` | Structured JSON critique schema & built-in arbitration | `src/tools/critique.mjs` | `T03` |
| `G3` | Expanded secret regexes (DB URIs, JWT, Stripe, Slack, HF) | `src/safety/redact.mjs` | `T02` |
| `G4` | Smart context packing (source/security hunks over lockfiles) | `src/router/pack.mjs` | `T03` |
| `G5` | Reasoning-token exhaustion & `400` fallback handling | `src/providers/` + escalation ladder | `T03` |
| `G6` | Cross-OS portability (no PowerShell/NVIDIA/personal-plugin lock-in) | `src/discovery/` + `agents/` + `skills/` | `T02`, `T05` |
| `G7` | SSRF validation on all base URLs + `redirect: "error"` | `src/safety/ssrf.mjs` | `T02` |
| `G8` | Two-way indirect prompt-injection fencing & error sanitization | `src/safety/fence.mjs` | `T02` |
| `G9` | Fix negative-cache poisoning on `AbortError` + bound queue | `src/providers/` + `src/router/queue.mjs` | `T02`, `T03` |
| `G10` | Token-budget & reasoning-model parameter guards | `src/providers/` | `T03` |
| `G11` | Strict `inputSchema` validation + progress notifications | `src/mcp/` | `T03` |
| `G12` | Block cloud forwarding when secrets/confidential triggers fire | `src/safety/airlock.mjs` | `T02` |
