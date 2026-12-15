---
title: Provider Cookbook
description: Connect llama-server Router Mode, Ollama, LM Studio, vLLM, opt-in cloud keys, and external compute adapters.
---

Fusion Bridge auto-discovers standard loopback inference servers and optional cloud API keys without vendor lock-in.

## Local inference servers ($0.00)

| Backend | Default URL | Notes |
| :--- | :--- | :--- |
| `llama-server` | `http://127.0.0.1:8080/v1` | Supports single-model and Router Mode (`--models-preset`) |
| Ollama | `http://127.0.0.1:11434` | Queries `/api/tags`, `/api/show`, and `/api/ps` |
| LM Studio | `http://127.0.0.1:1234/v1` | OpenAI-compatible local server |
| vLLM | `http://127.0.0.1:8000/v1` | OpenAI-compatible local GPU server |

### `llama-server` Router Mode

To run a fast daily model and a deep coding or critique model behind one `llama-server` process, copy `examples/llama-server/llama-models.ini.example` to `~/.config/fusion-bridge/llama-models.ini` and set your GGUF paths. Enable `auto_manage: true` in `config.json` to start and reap `llama-server` on demand.

### Ollama

1. Start Ollama locally (`ollama serve`).
2. Pull a fast model and a deeper critique model (for example `ollama pull gemma4:12b`).
3. Run `npx -y fusion-bridge@latest status --json` to confirm models appear under `local_endpoints`.

## Cloud providers (opt-in only)

Fusion Bridge checks environment variable presence (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`) without ever copying key values into `config.json`. Cloud calls stay blocked in `local-only` mode (`max_cost_usd: 0.0`). Switch to `budget-hybrid` or `cloud-multi-model` via `npx -y fusion-bridge@latest init` to opt in.
