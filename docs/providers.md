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

## External compute adapters (`fusion_dispatch`)

For Colab, Kaggle, Modal, RunPod, Slurm, or local media pipelines, configure a CLI (`stdin` to `stdout` JSON) or HTTP JSON adapter under `adapters` in `config.json`. See [adapters/examples/README.md](../adapters/examples/README.md) for ready-to-use Python and Node.js templates.
