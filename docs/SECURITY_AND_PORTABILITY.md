> [!IMPORTANT]
> **Architecture & Scope:** See [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) for the product architecture, MCP tool surface, and distribution model. This document is the `G1`–`G12` security, architecture, and portability audit reference.

# Fusion Bridge: Security & Portability Audit

This document summarizes the empirical findings and static security, architecture, and portability audit (`G1`–`G12`) conducted for the standalone, cross-platform public release of `fusion-bridge`.

## Audit Scope & Empirical Basis

- **Static Security & Portability Audit (`G1`–`G12`):** Reviewed secret redaction coverage, URL/redirect handling, prompt-injection boundaries, protocol error caching, queue bounds, and cross-OS assumptions.
- **Local & Multi-GPU Benchmarks:** Evaluated local inference stacks alongside multi-GPU remote runs using structured JSON critique schemas, calibration metrics, and adversarial refutation lenses.
- **Release Portability Checks:** Audited skills, subagent prompts, manifests, and examples to guarantee standalone operation across Windows, macOS, and Linux without external plugin dependencies.

## `G1`–`G12` Hardening Gap Table

| Gap ID | Priority | Summary | Resolution |
| :--- | :--- | :--- | :--- |
| `G1` | P0 | Adaptive local-first routing vs. static parallel broadcast | Capability & tier router (`src/router/`) |
| `G2` | P0 | Structured JSON critique schema & built-in arbitration | `fusion_critique` structured schema & arbitrator (`src/tools/critique.mjs`) |
| `G3` | P1 | Expanded secret redaction (DB URIs, JWT, Stripe, Slack, HF) | Deterministic redactor (`src/safety/redact.mjs`) |
| `G4` | P1 | Smart context packing (source/security hunks over lockfiles) | Context packer (`src/router/pack.mjs`) |
| `G5` | P1 | Reasoning-token exhaustion & `400` fallback handling | Provider error recovery & escalation ladder (`src/providers/`) |
| `G6` | P0 | Cross-OS portability (no OS-shell, NVIDIA-only, or external plugin lock-in) | Cross-OS discovery (`src/discovery/`), `agents/`, and standalone `skills/` |
| `G7` | P0 | SSRF validation on all base URLs + `redirect: "error"` | Unified URL validator & fetch policy (`src/safety/ssrf.mjs`) |
| `G8` | P0 | Two-way indirect prompt-injection fencing & error sanitization | Randomized boundary fencing (`src/safety/fence.mjs`) |
| `G9` | P1 | Prevent negative-cache poisoning on `AbortError` + bound request queue | Provider cache guard & bounded queue (`src/providers/`, `src/router/queue.mjs`) |
| `G10` | P1 | Token-budget & reasoning-model parameter guards | Provider parameter guards (`src/providers/`) |
| `G11` | P1 | Strict `inputSchema` validation + progress notifications | MCP server validator & streaming progress (`src/mcp/`) |
| `G12` | P1 | Block cloud forwarding when secrets or confidential markers trigger | Privacy airlock gate (`src/safety/airlock.mjs`) |

## What `G1` to `G12` Covered (All Fixed)

This list is the original audit plan. Every item below has shipped. The table above shows where each fix lives.

### P0 Items (Fixed Before Public Release)
1. **`G6` — Cross-Platform & Standalone Portability**:
   - Remove hardcoded Windows-only shell assumptions from `agents/repo-scout.md` and `agents/test-runner.md` so macOS, Linux, and Windows users all work out of the box.
   - Remove external local/third-party plugin dependencies from `skills/cross-critique/SKILL.md` in favor of `fusion_critique`'s built-in structured arbitrator and adversarial lenses.
   - Support NVIDIA, Apple Silicon, AMD, and CPU-only hosts cleanly in hardware/GPU readiness checks.
2. **`G7` — SSRF & HTTP Redirect Bypass**:
   - Validate local and remote base URLs uniformly (requiring HTTPS for non-loopback targets) and set `redirect: "error"` on all `fetch()` calls so `302`/`307` redirects cannot pivot to loopback or cloud metadata IPs.
3. **`G8` — Two-Way Indirect Prompt Injection**:
   - Wrap untrusted diffs and payloads in randomized boundary tags and sanitize external model outputs + HTTP error bodies before returning them to the host agent.
4. **`G1` & `G2` — Adaptive Routing & Built-in Structured Arbitration**:
   - Route routine, clean, or secret-bearing workloads locally (`$0.00`) instead of static parallel broadcast.
   - Enforce a structured JSON critique schema (`VERIFIED` / `VERIFIED_WITH_CAVEATS` / `REFUTED`) and built-in arbitration to eliminate raw-union false positives.

### P1 Items (Fixed)
- **`G3` & `G12` — Redaction & Privacy Routing**: Expand secret regexes (DB URIs, JWT `eyJ...`, Stripe `sk_live_`, Slack `xoxb-`, Hugging Face `hf_`, OpenAI `sk-...`, GitHub `ghp_`/`github_pat_`, AWS `AKIA...`, Google `AIza...`, Bearer tokens) and block cloud forwarding outright when secrets or confidential markers are detected.
- **`G4` — Smart Context Packing**: Prioritize source and security-relevant hunks over lockfiles/generated assets instead of naive prefix slicing at `40,000` chars.
- **`G5` & `G10` — Token Budget & Reasoning Fallback**: Handle reasoning-token exhaustion (`num_predict` / `4096`) and reasoning-model `400` parameter errors gracefully without silent quota waste.
- **`G9` & `G11` — Protocol Resilience & Streaming**: Fix negative-cache poisoning on `AbortError`, bound concurrent/queued requests, validate `inputSchema` types strictly, and stream MCP progress notifications.

## Future Loopback HTTP Transport Guard (MCP `2026-07-28`)

While the server runs over `stdio` today, `src/safety/loopback_http.mjs` implements five stateless MCP `2026-07-28` controls for any future local HTTP listener:

1. **Loopback bind only:** `assertLoopbackBindHost` permits only `127.0.0.1` or `::1` (rejects `0.0.0.0`, `::`, or empty hosts).
2. **`Host` allowlist (DNS rebinding):** normalizes port and case per RFC 9110 §4.2.3 and returns HTTP `403` outside `127.0.0.1`, `localhost`, and `[::1]`.
3. **`Origin` validation:** rejects `null`, non-loopback origins, and origins carrying userinfo, query strings, fragments, or non-root paths with HTTP `403`; allows absent `Origin` for CLI hosts.
4. **Conditional `Sec-Fetch-Site` blocklist:** blocks only `cross-site` and `same-site` with HTTP `403` (does not require `same-origin`).
5. **Stateless auth and parity:** requires `Authorization: Bearer` (SHA-256 + `crypto.timingSafeEqual`), `POST` with `Content-Type: application/json`, no CORS headers, and `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` parity (`400` + JSON-RPC `-32020 HeaderMismatch`).
