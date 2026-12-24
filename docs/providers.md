# Provider cookbook

Fusion Bridge auto-discovers standard loopback inference servers and optional cloud API keys without vendor lock-in.

## Local inference servers (`$0.00`)

On startup and `fusion_status` calls, Fusion Bridge probes these loopback endpoints:

| Backend | Default URL | Notes |
| :--- | :--- | :--- |
| `llama-server` | `http://127.0.0.1:8080/v1` | Supports single-model and Router Mode (`--models-preset`) |
| Ollama | `http://127.0.0.1:11434` | Queries `/api/tags` and `/api/show` for context and vision metadata |
| LM Studio | `http://127.0.0.1:1234/v1` | OpenAI-compatible local server |
| vLLM | `http://127.0.0.1:8000/v1` | OpenAI-compatible local GPU server |

### `llama-server` Router Mode

To run a fast daily model and a deep coding or critique model behind one `llama-server` process, copy [examples/llama-server/llama-models.ini.example](../examples/llama-server/llama-models.ini.example) to `~/.config/fusion-bridge/llama-models.ini` and update the `model =` paths to your GGUF files.

Fusion Bridge can also auto-start `llama-server` on demand when `auto_manage: true` is enabled for that backend in `config.json`, and cleanly reaps the child process on MCP shutdown.

In releases newer than v2.3.0, sessions that share a config folder also share a startup lock (`llama-server-<port>.lock` in that folder), so sessions that start together use one `llama-server` per port. If one session is already starting the server, the others wait for it and then use it. A lock left by a crashed session is recovered automatically.

### Ollama

1. Start Ollama locally (`ollama serve`).
2. Pull a fast model and a deeper coding or critique model (for example `ollama pull qwen2.5-coder:7b`).
3. Run `npx -y fusion-bridge@latest status --json` to confirm Ollama models appear under `local_endpoints`.

## Cloud providers (opt-in only)

Fusion Bridge checks for the presence of these environment variables (without logging or copying key values into `config.json`):

- `OPENAI_API_KEY`
- `ANTHROPIC_API_KEY`
- `GEMINI_API_KEY`
- `OPENROUTER_API_KEY`
- `GROQ_API_KEY`

Cloud providers are **never called** in `local-only` mode (`max_cost_usd: 0.0`). To allow controlled cloud escalation or cloud-only routing on GPU-less machines, run `npx -y fusion-bridge@latest init` and choose `budget-hybrid` or `cloud-multi-model`.

### BYOK data-retention and ZDR policies

You can classify each BYOK provider in `~/.config/fusion-bridge/config.json` so non-training or ZDR providers can assist on `internal` workspace requests while training/logging free tiers stay locked to `public` requests:

| Provider tier | Recommended `data_retention` | `public_only` | Wire enforcement |
| :--- | :--- | :--- | :--- |
| Groq Cloud (free or paid) | `"no_training"` (or `"zdr"` after enabling Console ZDR) | `false` | Vendor terms prohibit training; Console toggle disables logs |
| OpenRouter (`openrouter.ai`) | `"no_training"` or `"zdr"` | `false` | Sends `provider: { data_collection: "deny" }` or `{ zdr: true, data_collection: "deny" }` |
| Gemini AI Studio free tier | `"trains_or_logs"` | `true` | Public requests only (use paid billing for non-training terms) |
| NVIDIA NIM trial (`integrate.api.nvidia.com`) | `"trains_or_logs"` | `true` | Public prototyping only |
| Paid commercial APIs (OpenAI, Anthropic, Gemini paid) | `"no_training"` or `"zdr"` | `false` | Commercial non-training terms |

```json
{
  "privacy_mode": "hybrid",
  "cloud_spend_opt_in": false,
  "max_cost_usd": 0.0,
  "cloud_providers": {
    "openrouter": {
      "enabled": true,
      "base_url": "https://openrouter.ai/api/v1",
      "model": "openrouter/free",
      "api_key_env": "OPENROUTER_API_KEY",
      "cost_tier": "free",
      "data_retention": "no_training"
    },
    "groq": {
      "enabled": true,
      "base_url": "https://api.groq.com/openai/v1",
      "model": "openai/gpt-oss-20b",
      "api_key_env": "GROQ_API_KEY",
      "cost_tier": "free",
      "data_retention": "no_training"
    }
  }
}
```

Even with `data_retention: "zdr"`, Layer-1 gates keep `confidential`, `local_only`, detected secrets, and uninspected images off all cloud providers.

## External compute adapters (`fusion_dispatch`)

For Colab, Kaggle, Modal, RunPod, Slurm, or local media pipelines, configure a CLI (`stdin` to `stdout` JSON) or HTTP JSON adapter under `adapters` in `config.json`. See [adapters/examples/README.md](../adapters/examples/README.md) for ready-to-use Python and Node.js templates.
