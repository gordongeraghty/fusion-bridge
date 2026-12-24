---
title: Provider Cookbook
description: Connect llama-server Router Mode, Ollama, LM Studio, vLLM, opt-in cloud keys, and external compute adapters.
---

Fusion Bridge auto-discovers standard loopback inference servers and optional cloud API keys without vendor lock-in.

## Hardware sizing for local models

Most thin-and-light laptops lack the memory bandwidth or VRAM to run 12B+ coding models locally. Use this sizing guide before pulling large weights:

| Local hardware | Practical model size | Recommended preset |
| :--- | :--- | :--- |
| Apple Silicon `16 GB+` unified memory or `8 to 12 GB+` discrete VRAM | `7B to 14B` fast offload (`gemma4:12b`); `26B to 27B` with `12 GB+` VRAM / `32 GB+` RAM | `local-only` (`max_cost_usd: 0.0`) |
| `8 GB` VRAM or `16 GB` system RAM | `4B to 8B` quantized models for log summaries and boilerplate | `local-only` or `budget-hybrid` (`max_cost_usd: 0.5`) |
| No local GPU / `8 GB` RAM laptop | Skip CPU-only local models | `cloud-multi-model` (`max_cost_usd: 2.0`) |

## Local inference servers ($0.00)

| Backend | Default URL | Notes |
| :--- | :--- | :--- |
| `llama-server` | `http://127.0.0.1:8080/v1` | Supports single-model and Router Mode (`--models-preset`) |
| Ollama | `http://127.0.0.1:11434` | Queries `/api/tags`, `/api/show`, and `/api/ps` |
| LM Studio | `http://127.0.0.1:1234/v1` | OpenAI-compatible local server |
| vLLM | `http://127.0.0.1:8000/v1` | OpenAI-compatible local GPU server |

### `llama-server` Router Mode

To run a fast daily model and a deep coding or critique model behind one `llama-server` process, copy `examples/llama-server/llama-models.ini.example` to `~/.config/fusion-bridge/llama-models.ini` and set your GGUF paths. Enable `auto_manage: true` in `config.json` to start and reap `llama-server` on demand.

In releases newer than v2.3.0, sessions that share a config folder also share a startup lock (`llama-server-<port>.lock` in that folder), so sessions that start together use one `llama-server` per port. If one session is already starting the server, the others wait for it and then use it. A lock left by a crashed session is recovered automatically.

### Ollama

1. Start Ollama locally (`ollama serve`).
2. Pull a fast model and a deeper critique model (for example `ollama pull gemma4:12b`).
3. Run `npx -y fusion-bridge@latest status --json` to confirm models appear under `local_endpoints`.

## Cloud providers (opt-in only)

Fusion Bridge checks environment variable presence (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`) without ever copying key values into `config.json`. Cloud calls stay blocked in `local-only` mode (`max_cost_usd: 0.0`). Switch to `budget-hybrid` or `cloud-multi-model` via `npx -y fusion-bridge@latest init` to opt in.

### BYOK data-retention and ZDR policies

Classify each BYOK provider in `~/.config/fusion-bridge/config.json` so non-training or ZDR providers can handle `internal` workspace requests while training/logging free tiers stay locked to `public` requests:

| Provider tier | Recommended `data_retention` | `public_only` | Wire enforcement |
| :--- | :--- | :--- | :--- |
| Groq Cloud (free or paid) | `"no_training"` (or `"zdr"` after enabling Console ZDR) | `false` | Vendor terms prohibit training; Console toggle disables logs |
| OpenRouter (`openrouter.ai`) | `"no_training"` or `"zdr"` | `false` | Sends `provider: { data_collection: "deny" }` or `{ zdr: true, data_collection: "deny" }` |
| Gemini AI Studio free tier | `"trains_or_logs"` | `true` | Public requests only (use paid billing for non-training terms) |
| NVIDIA NIM trial (`integrate.api.nvidia.com`) | `"trains_or_logs"` | `true` | Public prototyping only |
| Paid commercial APIs (OpenAI, Anthropic, Gemini paid) | `"no_training"` or `"zdr"` | `false` | Commercial non-training terms |

Even with `data_retention: "zdr"`, Layer-1 gates keep `confidential`, `local_only`, detected secrets, and uninspected images off all cloud providers.
