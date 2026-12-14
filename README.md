# Fusion Bridge (`fusion-bridge`)

[![npm version](https://img.shields.io/npm/v/fusion-bridge?color=1d5fa7)](https://www.npmjs.com/package/fusion-bridge)
[![License: MIT](https://img.shields.io/badge/license-MIT-1d5fa7.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-1d5fa7.svg)](package.json)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18.0.0-1d5fa7.svg)](package.json)

**Route routine agent tasks to free local models, run cross-family code critiques, and enforce deterministic secret and budget gates — with zero runtime dependencies.**

`fusion-bridge` is a local `stdio` MCP server for **Antigravity, Claude Code, Cursor, Windsurf, and Codex** across **Windows, macOS, and Linux**. Without any configuration, it auto-discovers your local GPU and inference servers (`llama-server`, Ollama, LM Studio, vLLM) and stays strictly in **`$0.00` local-first mode**.

**[Interactive Docs & Config Builder](https://gordongeraghty.github.io/fusion-bridge/)** · **[Universal Host Guide](AGENTS.md)** · **[Recipes](recipes/README.md)** · **[Architecture Spec](docs/VISION_V2.md)**

---

## How Fusion Bridge Works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/v2.0.1/docs/assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/v2.0.1/docs/assets/architecture-light.svg">
  <img alt="How Fusion Bridge routes tasks safely from your host agent through the Layer-1 Safety Gate to local inference, opt-in cloud providers, or compute adapters" src="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/v2.0.1/docs/assets/architecture-light.svg">
</picture>

---

## 30-Second Setup

### Option A: Auto-Updating `v2.x` (Recommended)

Add `fusion-bridge` to your MCP host config. Your client picks up `v2.x` fixes on restart without crossing `v3` breaking changes:

```json
{
  "mcpServers": {
    "fusion-bridge": {
      "command": "npx",
      "args": ["-y", "fusion-bridge@2"]
    }
  }
}
```

- **Antigravity:** Add to `mcp_config.json` (or install as a plugin with [plugin.json](plugin.json)).
- **Claude Code:** Run `claude mcp add fusion-bridge -- npx -y fusion-bridge@2` or use [.claude-plugin/plugin.json](.claude-plugin/plugin.json).
- **Cursor / Windsurf:** Paste the JSON above into `~/.cursor/mcp.json` or `~/.codeium/windsurf/mcp_config.json`.
- **Codex:** Add `[mcp_servers.fusion-bridge]` with `command = "npx"` and `args = ["-y", "fusion-bridge@2"]` to `~/.codex/config.toml`.

### Option B: Pinned / Offline Install

```bash
npm install -g fusion-bridge@2.0.1
```

```json
{
  "mcpServers": {
    "fusion-bridge": {
      "command": "fusion-bridge"
    }
  }
}
```

### Optional Onboarding & Live Self-Test

```bash
# Discover hardware, local models, and API keys; write ~/.config/fusion-bridge/config.json
npx fusion-bridge init

# Run a 15-second live safety, redaction, airlock, and connectivity check
npx fusion-bridge doctor

# Air-gapped / offline verification (zero network calls)
npx fusion-bridge doctor --offline
```

---

## Which Tool Should I Use?

`fusion-bridge` exposes **4 core tools** and **1 adapter-activated tool** (`fusion_dispatch`):

| Task | MCP Tool | What It Does |
| :--- | :--- | :--- |
| Check GPUs, local servers & savings | **`fusion_status`** | Discovers NVIDIA/Apple/AMD/CPU headroom, active preset, circuit breakers, and local Savings & Health Scorecard. |
| Offload boilerplate, triage, or screenshots | **`fusion_delegate`** | Runs bounded `text` or `image` tasks with explicit `accept` / `constraints` contracts and optional `escalate: true`. |
| Review a diff or plan across model families | **`fusion_critique`** | Audits code or specs using `correctness`, `security`, `hallucination`, and `scope_drift` lenses with structured JSON arbitration. |
| Run parallel critiques or batch subtasks | **`fusion_fanout`** | Executes multiple tasks in one call — concurrent on cloud/multi-GPU, safely serialized on single-GPU local hosts. |
| Launch external GPU/cluster jobs | **`fusion_dispatch`** | Appears in `tools/list` **only** when a CLI or HTTP adapter (Colab, Kaggle, Modal, RunPod, Slurm) is configured. |

### Everyday Shortcuts

- **`/fusion-offload`** ([SKILL.md](skills/fusion-offload/SKILL.md)) — Peel off bounded subtasks from your primary frontier agent.
- **`/cross-critique`** ([SKILL.md](skills/cross-critique/SKILL.md)) — Get an anti-hallucination second opinion before merging risky changes.
- **`@repo-scout` & `@test-runner`** ([agents/](agents/repo-scout.md)) — Keep noisy symbol searches and test logs out of your main context window.

---

## Smart Routing & Cross-Family Critique

Before any request leaves your machine, `fusion-bridge` drops lockfiles, checks the small-tier context window, routes cheap-first (`$0.00` local), and escalates at most twice:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/v2.0.1/docs/assets/routing-critique-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/v2.0.1/docs/assets/routing-critique-light.svg">
  <img alt="Flowchart showing context-floor check, $0.00 local fast tier, max-2 escalation, and structured arbitration returning verification_needed true" src="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/v2.0.1/docs/assets/routing-critique-light.svg">
</picture>

Every response returns provenance metadata (`backend_used`, `tier`, `escalated`, `redactions_applied`, `verification_needed: true`) so host agents verify cited paths and run tests locally instead of trusting external claims blindly.

---

## Starter Presets (`~/.config/fusion-bridge/config.json`)

| Preset | Spend Default | Best For |
| :--- | :--- | :--- |
| **`local-only`** *(default)* | `$0.00` | Air-gapped loopback inference (`llama-server`, Ollama, LM Studio, vLLM). Never sends data off-machine. |
| **`budget-hybrid`** | Capped | Local-first routing with controlled escalation (`max_escalations: 2`) to low-cost or frontier cloud APIs. |
| **`cloud-multi-model`** | Capped | GPU-less laptops routing across `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, or `GROQ_API_KEY`. |
| **`research-multicloud`** | Capped | Enables CLI/HTTP compute adapters (`fusion_dispatch`) alongside local and cloud models. |

---

## Deterministic Layer-1 Safety Stack

Every safety boundary runs in deterministic Node.js code before dispatch — never delegated to an LLM:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/v2.0.1/docs/assets/safety-stack-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/v2.0.1/docs/assets/safety-stack-light.svg">
  <img alt="Six compensating Layer-1 Node.js safety gates: Secret Redaction, Privacy Airlock, Hard Budget Cap, Hardware and VRAM Guard, SSRF and Redirect Block, and Injection Fence and Path Guard" src="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/v2.0.1/docs/assets/safety-stack-light.svg">
</picture>

---

## FAQ

<details>
<summary>Does fusion-bridge ever spend my cloud API keys automatically?</summary>

No. Unconfigured installs default to `local-only` with `max_cost_usd: 0.0`. Paid cloud providers are only used when you explicitly opt into a cloud/hybrid preset or configure a spend cap.

</details>

<details>
<summary>Why don't I see fusion_dispatch in my tool list?</summary>

`fusion_dispatch` is adapter-activated. It appears in `tools/list` only after you enable at least one CLI or HTTP compute adapter in `~/.config/fusion-bridge/config.json` (see [adapters/examples/README.md](adapters/examples/README.md)).

</details>

<details>
<summary>What happens when I run offline or air-gapped?</summary>

In `local-only` or `--offline` mode, `fusion-bridge` blocks all non-loopback network calls (including daily npm update checks) and routes strictly to `127.0.0.1` / `localhost` inference servers.

</details>

---

## Included Assets & Further Reading

- **Interactive Docs & Config Builder:** [https://gordongeraghty.github.io/fusion-bridge/](https://gordongeraghty.github.io/fusion-bridge/)
- **Universal Host Agent Guide:** [AGENTS.md](AGENTS.md)
- **Compute Adapter Templates:** [adapters/examples/README.md](adapters/examples/README.md) (`cli_adapter_template.py` + `http_adapter_template.mjs`)
- **Starter Recipes & `llama-server` Example:** [recipes/README.md](recipes/README.md), [examples/llama-server/llama-models.ini.example](examples/llama-server/llama-models.ini.example)
- **Architecture & Security Audit:** [docs/VISION_V2.md](docs/VISION_V2.md), [docs/HANDOFF_V2_ROADMAP.md](docs/HANDOFF_V2_ROADMAP.md)
- **Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md) · **License:** [MIT](LICENSE)
