---
title: Privacy Policy
description: Local-first data handling, secret redaction, and outbound network scope for Fusion Bridge MCP.
---

**Effective Date:** 18 December 2026
**Package and Registry ID:** `fusion-bridge` (`io.github.gordongeraghty/fusion-bridge`)
**Publisher:** Gordon Geraghty ([gordongeraghty.com](https://gordongeraghty.com))

## 1. Overview and Local-First Architecture

Fusion Bridge is an open-source, zero-dependency Model Context Protocol (MCP) router that executes locally on your machine over standard input/output (`stdio`).

- **No publisher servers:** The publisher operates zero backend servers, cloud relays, or analytics endpoints for Fusion Bridge.
- **No telemetry or tracking:** Fusion Bridge never transmits usage analytics, crash reports, prompts, file contents, environment variables, or personal data to the publisher.
- **No accounts required:** Fusion Bridge requires no sign-up or publisher authentication.

## 2. Data Stored Locally on Your Device

Fusion Bridge writes configuration and operational state exclusively to your local filesystem under `~/.config/fusion-bridge/` across Windows, macOS, and Linux (overridable via `FUSION_CONFIG_DIR`), and optionally reads a legacy environment file at `~/.gemini/config/fusion-bridge.env` (overridable via `FUSION_LEGACY_ENV_PATH`):

- `config.json`: Your configured model endpoints, routing thresholds, and budget caps. API keys should be referenced via environment variable names (such as `OPENAI_API_KEY`) rather than stored in plaintext.
- `ledger.jsonl`: An append-only local audit log recording tool invocations, token counts, latency, model identifiers, and estimated USD cost so `fusion_status` and the local HTML dashboard can report spend and savings. Prompts and code snippets are not remotely synced.
- `update-check.json` (optional cache): Stores the timestamp and latest version string from a periodic npm registry check (at most once every 24 hours when update checks are enabled).
- `llama-server-<port>.lock` (temporary): Written while Fusion Bridge starts a local `llama-server`, so that two sessions do not start it twice. Holds a process ID, a random token, and an expiry time. It is removed when startup ends. A crash can leave it behind until the next start.
- `gpu0.lease.lock` (temporary, opt-in): Written only when the opt-in `magnitude` backend is enabled (with `lease_guard` not set to `false`), to coordinate managed `llama-server` starts and Magnitude runs on GPU 0. Holds a process ID, a random token, and an expiry time. It is removed when the start or run ends. A crash can leave it behind until the next acquisition.

You can inspect or delete these local files at any time.

## 3. Outbound Network Connections

By default, Fusion Bridge ships in **`local-only` mode** (`max_cost_usd: 0.0`), where model inference traffic is restricted strictly to local loopback interfaces (`127.0.0.1` / `localhost`, such as `llama-server`, Ollama, LM Studio, or vLLM).

Outbound internet requests occur only under the following user-controlled conditions:

1. **User-Configured Cloud LLM Providers (Opt-In Only):** If you explicitly configure a hybrid or cloud preset (or supply a remote HTTPS endpoint and API key), Fusion Bridge sends the prompt/context payload for routed `fusion_delegate`, `fusion_critique`, or `fusion_fanout` calls directly from your machine to your chosen provider endpoint:
   - OpenAI (`https://api.openai.com`)
   - Anthropic (`https://api.anthropic.com`)
   - Google Gemini (`https://generativelanguage.googleapis.com`)
   - OpenRouter (`https://openrouter.ai`)
   - Groq (`https://api.groq.com`)
   - NVIDIA NIM (`https://integrate.api.nvidia.com`)
   - Any custom OpenAI-compatible HTTPS endpoint you explicitly configure and allowlist.
   Data sent to third-party model providers is governed by each provider's respective privacy policy and your API account data-retention settings.
2. **npm Registry Version Check (`registry.npmjs.org`):** When running `fusion_status` or interactive CLI commands outside `local-only` or offline mode, Fusion Bridge may query `` `https://registry.npmjs.org/fusion-bridge/latest` `` at most once per 24 hours to notify you of security or protocol updates. No user data or telemetry is sent beyond a standard HTTP `GET` request. Set `FUSION_DISABLE_UPDATE_CHECK=1` or `FUSION_OFFLINE=1` (or run in default `local-only` / `--offline` mode) to disable this check completely.

## 4. Built-In Security and Secret Redaction Controls

Before any payload leaves Fusion Bridge toward a model endpoint or CLI adapter:

- **Layer-1 Secret Redaction (`src/safety/redact.mjs`):** Automatic pattern matching strips common API keys, bearer tokens, private keys, AWS credentials, and secret assignments before outbound dispatch.
- **SSRF and Metadata Blocking (`src/safety/ssrf.mjs`):** Outbound requests validate DNS resolution and block cloud instance metadata ranges (`169.254.0.0/16` and `100.64.0.0/10`), unexpected private network hops, and unsafe cross-host redirects.

## 5. Third-Party CLI Adapters (`fusion_dispatch`)

`fusion_dispatch` is disabled and hidden from `tools/list` by default. It activates only if you explicitly enable an external local CLI adapter in your configuration, executing strictly within your configured local environment without shell interpolation (`shell: false`).

## 6. Contact and Disclosures

For privacy questions write to `gordon.geraghty@gmail.com` or open an issue at [github.com/gordongeraghty/fusion-bridge/issues](https://github.com/gordongeraghty/fusion-bridge/issues). For security vulnerabilities, follow [SECURITY.md](https://github.com/gordongeraghty/fusion-bridge/blob/main/.github/SECURITY.md).
