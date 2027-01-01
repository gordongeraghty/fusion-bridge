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

Fusion Bridge writes configuration and operational state to your local filesystem under `~/.config/fusion-bridge/` across Windows, macOS, and Linux (overridable via `FUSION_CONFIG_DIR`). `fusion-bridge init --host opencode` and `--host cursor` also write outside that folder. The first writes the OpenCode config at `~/.config/opencode/opencode.jsonc`, or `./opencode.jsonc` with `--project`. If only an `opencode.json` file exists there, it updates that file. `fusion-bridge init --host cursor` writes `~/.cursor/mcp.json`, or `./.cursor/mcp.json` with `--project`. Both keep a `.bak` copy of the file they change. Fusion Bridge also reads a legacy environment file, if you have one, at `~/.gemini/config/fusion-bridge.env` (overridable via `FUSION_LEGACY_ENV_PATH`). Files in the config folder:

- `config.json`: Your configured model endpoints, routing thresholds, and budget caps. API keys should be referenced via environment variable names (such as `OPENAI_API_KEY`) rather than stored in plaintext.
- `config.json.bak`: A copy of your previous `config.json`, if you had one. `fusion-bridge init` and `fusion-bridge services enable` or `disable` make it when they save a change.
- `ledger.jsonl`: An append-only local audit log. `fusion_status`, `stats`, and the dashboard read it to report spend and savings. Each record holds details of one call, such as the time, session ID, tool, backend, model, token counts, file size, latency, estimated USD cost and savings, secret counts, error code, and a short label such as `delegate (4 file(s), text)`. These records do not store prompts, code, file names, or answers. A ClaimCheck receipt is also written here: it holds the path of the specification file, the git commit ID, checksums, model names and the result. Fusion Bridge does not upload this file. `fusion_status` returns totals and recent call details from it to your MCP host.
- `update-check.json` (optional cache): Stores the time of the last npm registry check and, if it succeeded, the latest version string. Fusion Bridge reads it so that it does not ask again for 24 hours after a successful check, or for 1 hour after a failed one.
- `spillover/` (folder): Full answers that were too long for a limited reply. A file is written only when the reply limit applies: in Antigravity, or when you set `max_inline_reply_bytes`. Each file holds one whole answer, so it can quote your code or documents, also from a project that you marked `local_only`. Known kinds of secret are hidden first. Files older than 7 days are deleted when the server starts and when it saves another answer. You can delete the folder at any time: Fusion Bridge never reads it back.
- `daemon-ledger.json`: The local `llama-server` that Fusion Bridge started: process ID, address (`127.0.0.1` or `::1`), port, start time, and model name. An entry is removed when that server stops, or at the next start if it is gone. You can delete the file at any time.
- `daemon-ledger.json.bak`: A copy of `daemon-ledger.json` from before the last change. It can still hold the entry of a server that has stopped. You can delete it at any time.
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
2. **npm Registry Version Check (`registry.npmjs.org`):** When running `fusion_status` or `fusion-bridge status` outside `local-only` or offline mode, Fusion Bridge may query `` `https://registry.npmjs.org/fusion-bridge/latest` `` to notify you of security or protocol updates. After a successful check it does not ask again for 24 hours. After a failed check it waits 1 hour, so a dashboard auto-refresh in that time sends nothing to npm. If it cannot save `update-check.json`, each running copy of Fusion Bridge keeps the wait in memory only, so a new copy can ask again sooner. No user data or telemetry is sent beyond a standard HTTP `GET` request. Set `FUSION_DISABLE_UPDATE_CHECK=1` or `FUSION_OFFLINE=1` (or run in default `local-only` / `--offline` mode) to disable this check completely.
3. **HTTP Compute Adapters (Opt-In Only):** If you add an HTTP adapter and turn on `allow_adapters`, `fusion_dispatch` sends the job payload to the URL you set. `fusion_status` with `refresh: true`, `fusion-bridge status --refresh`, and `fusion-bridge doctor` also send that adapter a small readiness request. Requests to a remote URL stay blocked in `local-only` and offline mode. A project listed under `project_rules.local_only` runs no adapter at all.

If you start Fusion Bridge with `npx -y fusion-bridge@latest`, npm itself can contact the npm registry to find the latest version. This happens before Fusion Bridge runs, so the settings above do not stop it. To avoid it, install the package once with `npm i -g fusion-bridge` and use the command `fusion-bridge` in your host config.

## 4. Built-In Security and Secret Redaction Controls

Fusion Bridge cannot scan images for secrets. By default it does not send them to a cloud provider. It can send them if you mark the call `public`, set `allow_cloud_images: true`, or set `block_cloud_on_secret: false`.

Before any text goes to a cloud provider, a compute adapter, or a model server on another machine (a model on your own loopback address, or an adapter you mark as `locality: "local"`, gets the original text unless you set `redact_always: true` in `config.json`):

- **Layer-1 Secret Redaction (`src/safety/redact.mjs`):** Automatic pattern matching strips common API keys, bearer tokens, private keys, AWS credentials, and secret assignments before outbound dispatch.
- **SSRF and Metadata Blocking (`src/safety/ssrf.mjs`):** Outbound requests validate DNS resolution and block cloud instance metadata ranges (`169.254.0.0/16` and `100.64.0.0/10`), unexpected private network hops, and all HTTP redirects.

## 5. Third-Party Compute Adapters (`fusion_dispatch`)

`fusion_dispatch` is hidden from `tools/list` by default. It appears only after you add and enable a CLI or HTTP adapter in your configuration, and it runs only when `allow_adapters` is on. A CLI adapter is a program on your machine, started without a shell (`shell: false`). An HTTP adapter receives the job payload at the URL you set. What an adapter does with the data is up to that adapter.

## 6. Contact and Disclosures

For privacy questions write to `gordon.geraghty@gmail.com` or open an issue at [github.com/gordongeraghty/fusion-bridge/issues](https://github.com/gordongeraghty/fusion-bridge/issues). For security vulnerabilities, follow [SECURITY.md](https://github.com/gordongeraghty/fusion-bridge/blob/main/.github/SECURITY.md).
