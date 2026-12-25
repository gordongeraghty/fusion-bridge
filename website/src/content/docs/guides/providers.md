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

**Community-reported server:** [colibri](https://github.com/JustVugg/colibri) (Apache-2.0) is community-reported and not tested by this project. Its documented OpenAI-compatible address is `http://127.0.0.1:8000/v1`. Because Fusion Bridge already probes that address for vLLM, `colibri` will probably show up as `vllm`. Keep it bound to `127.0.0.1`, never `0.0.0.0`. Each model keeps its own licence.

### `llama-server` Router Mode

To run a fast daily model and a deep coding or critique model behind one `llama-server` process, copy `examples/llama-server/llama-models.ini.example` to `~/.config/fusion-bridge/llama-models.ini` and set your GGUF paths. Enable `auto_manage: true` in `config.json` to start and reap `llama-server` on demand.

From v2.4.0, sessions that share a config folder also share a startup lock (`llama-server-<port>.lock` in that folder), so sessions that start together use one `llama-server` per port. If one session is already starting the server, the others wait for it and then use it. A lock left by a crashed session is recovered automatically.

### Ollama

1. Start Ollama locally (`ollama serve`).
2. Pull a fast model and a deeper critique model (for example `ollama pull gemma4:12b`).
3. Run `npx -y fusion-bridge@latest status --json` to confirm models appear under `local_endpoints`.

## Cloud providers (opt-in only)

Fusion Bridge checks environment variable presence (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `NVIDIA_API_KEY`, `OPENCODE_API_KEY`) without ever copying key values into `config.json`. Cloud calls stay blocked in `local-only` mode (`max_cost_usd: 0.0`). Switch to `budget-hybrid` or `cloud-multi-model` via `npx -y fusion-bridge@latest init` to opt in.

### BYOK data-retention and ZDR policies

BYOK means "bring your own key". ZDR means "zero data retention": the provider does not store your prompts.

- **Private work** (`internal`, the default) can use providers marked `no_training` or `zdr`. A paid provider with no mark is treated as `no_training`, so mark each one.
- **Public work** (`public`) can also use free tiers that train on or log prompts.
- **Detected secrets, `confidential`, and `local_only` work** never goes to any cloud provider.

Classify each BYOK provider in `~/.config/fusion-bridge/config.json` so non-training or ZDR providers can handle `internal` workspace requests while training/logging free tiers stay locked to `public` requests:

| Provider tier | `data_retention` | Wire / access rule |
| :--- | :--- | :--- |
| Groq Cloud | `"no_training"` or `"zdr"` | `public_only: false`; no training |
| OpenRouter | `"no_training"` or `"zdr"` | `public_only: false`; sends `data_collection: "deny"` (+ `zdr: true`) |
| Gemini free tier | `"trains_or_logs"` | `public_only: true` |
| NVIDIA NIM trial | `"trains_or_logs"` | `public_only: true` |
| Paid commercial APIs | `"no_training"` or `"zdr"` | `public_only: false` |

`fusion-bridge services enable` always limits free providers to public work (`public_only: true`). To use one for private work, set `data_retention` and `public_only: false` in `config.json`, after you check the provider's terms.

Even with `data_retention: "zdr"`, Layer-1 gates keep `confidential`, `local_only`, detected secrets, and uninspected images off all cloud providers.
