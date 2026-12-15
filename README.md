<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/readme-cover-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/readme-cover-light.svg">
  <img width="100%" alt="Fusion Bridge: Local-first MCP router, cross-family critique, and Layer-1 safety gates" src="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/readme-cover-light.svg">
</picture>

<div align="center">
  <p>
    <strong>English</strong> |
    <a href="./docs/i18n/README.zh-CN.md">简体中文</a> |
    <a href="./docs/i18n/README.es.md">Español</a> |
    <a href="./docs/i18n/README.ja.md">日本語</a> |
    <a href="./docs/i18n/README.ko.md">한국어</a> |
    <a href="./docs/i18n/README.fr.md">Français</a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/fusion-bridge"><img src="https://img.shields.io/npm/v/fusion-bridge?color=1d5fa7" alt="npm version"></a>
    <a href="https://github.com/gordongeraghty/fusion-bridge/actions/workflows/ci.yml"><img src="https://github.com/gordongeraghty/fusion-bridge/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI Test Suite"></a>
    <a href="package.json"><img src="https://img.shields.io/badge/dependencies-0-1d5fa7.svg" alt="Zero Dependencies"></a>
    <a href="package.json"><img src="https://img.shields.io/badge/node-%3E%3D18.0.0-1d5fa7.svg" alt="Node.js 18 or newer"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-1d5fa7.svg" alt="MIT License"></a>
    <a href="https://gordongeraghty.github.io/fusion-bridge/"><img src="https://img.shields.io/badge/docs-interactive%20workbench-1d5fa7.svg" alt="Interactive Docs"></a>
  </p>
</div>

Fusion Bridge is a zero-dependency local `stdio` MCP server for Antigravity, Claude Code, Cursor, Windsurf, and Codex on Windows, macOS, and Linux. It routes routine tasks to local models (`llama-server`, Ollama, LM Studio, vLLM), runs cross-family code critiques, and enforces secret redaction and budget caps in Node.js code before anything leaves your machine.

Without a config file, it detects your local GPU and inference servers and stays in `$0.00` local-only mode.

## Start here

| Your situation | Read this | Done when |
| :--- | :--- | :--- |
| Setting up Fusion Bridge for the first time | [Quick start](docs/quick-start.md) | `npx -y fusion-bridge@latest doctor` passes and your agent sees `fusion_status` |
| Want to try the interactive config builder and safety simulator | [Interactive docs workbench](https://gordongeraghty.github.io/fusion-bridge/) | You have copied your host JSON and tested a routing scenario |
| Connecting `llama-server`, Ollama, LM Studio, vLLM, or cloud keys | [Provider cookbook](docs/providers.md) | `fusion_status` lists your backend as reachable |
| Changing presets, spend caps, or VRAM thresholds | [Configuration reference](docs/configuration.md) | `~/.config/fusion-bridge/config.json` validates with zero errors |
| Looking up CLI flags or MCP tool schemas | [CLI and MCP reference](docs/cli-reference.md) | You have the exact tool parameters and provenance fields |
| Something fails or `fusion_dispatch` is missing | [Troubleshooting](docs/troubleshooting.md) | The check passes or you know which setting to update |

---

## How Fusion Bridge works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/architecture-light.svg">
  <img width="100%" alt="How Fusion Bridge routes tasks safely from your host agent through the Layer-1 Safety Gate to local inference, opt-in cloud providers, or compute adapters" src="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/architecture-light.svg">
</picture>

---

## 30-second setup

### Auto-updating install (recommended)

Add `fusion-bridge` to your MCP host config. Your client pulls the latest release automatically on restart:

```json
{
  "mcpServers": {
    "fusion-bridge": {
      "command": "npx",
      "args": ["-y", "fusion-bridge@latest"]
    }
  }
}
```

- **Antigravity**: add to `mcp_config.json`, or install as a plugin with [plugin.json](plugin.json).
- **Claude Code**: run `claude mcp add fusion-bridge -- npx -y fusion-bridge@latest` or use [.claude-plugin/plugin.json](.claude-plugin/plugin.json).
- **Cursor and Windsurf**: paste the JSON above into `~/.cursor/mcp.json` or `~/.codeium/windsurf/mcp_config.json`.
- **Codex**: add `[mcp_servers.fusion-bridge]` with `command = "npx"` and `args = ["-y", "fusion-bridge@latest"]` to `~/.codex/config.toml`.

### Pinned or offline install

```bash
npm install -g fusion-bridge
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

### Onboarding and self-test

```bash
# Detect hardware, local models, and API keys; write ~/.config/fusion-bridge/config.json
npx -y fusion-bridge@latest init

# Run a 15-second safety, redaction, airlock, and connectivity check
npx -y fusion-bridge@latest doctor

# Air-gapped verification (no network calls)
npx -y fusion-bridge@latest doctor --offline

# Inspect session or all-time savings, context avoided, and model usage
npx -y fusion-bridge@latest stats --session
npx -y fusion-bridge@latest stats --all
```

---

## Which tool to use

`fusion-bridge` registers four core tools plus `fusion_dispatch` when a compute adapter is configured:

| Task | MCP tool | What it does |
| :--- | :--- | :--- |
| Check GPUs, local servers, and savings | `fusion_status` | Probes NVIDIA, Apple Silicon, AMD, or CPU headroom, active preset, circuit breakers, live session/7-day/all-time telemetry, and the interactive MCP App (`ui://fusion-bridge/dashboard.html`). |
| Offload boilerplate, logs, or screenshots | `fusion_delegate` | Runs bounded `text` or `image` tasks with guarded `file_paths` offload, ephemeral `continuation_id`, structural `tier: "auto"` routing, `accept`/`constraints`, and optional `escalate: true`. |
| Review a diff or plan across model families | `fusion_critique` | Audits diffs or guarded `file_paths` using `correctness`, `security`, `hallucination`, and `scope_drift` lenses with structured JSON arbitration and `continuation_id` support. |
| Run parallel critiques or batch subtasks | `fusion_fanout` | Runs multiple tasks in one call: parallel on cloud or multi-GPU hosts, serialized on a single GPU. |
| Launch external GPU or cluster jobs | `fusion_dispatch` | Appears in `tools/list` only after you enable a CLI or HTTP adapter (Colab, Kaggle, Modal, RunPod, Slurm). |

You can also use the included [/fusion-offload](skills/fusion-offload/SKILL.md), [/cross-critique](skills/cross-critique/SKILL.md), and [/fusion-stats](skills/fusion-stats/SKILL.md) skills, or delegate noisy symbol searches and test runs to the [@repo-scout](agents/repo-scout.md) and [@test-runner](agents/test-runner.md) subagents.

---

## Telemetry dashboard and savings CLI

`fusion-bridge` ships a zero-dependency MCP App (`ui://fusion-bridge/dashboard.html`) and a terminal `stats` command so you can inspect dollar savings, frontier context avoided, per-model efficiency, hardware headroom, and Layer-1 safety events per session, over the last 7 days, or all-time:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/telemetry-dashboard-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/telemetry-dashboard-light.svg">
  <img width="100%" alt="Fusion Bridge Telemetry Dashboard showing Frontier Spend Saved, Frontier Context Avoided, Local Execution Share, Layer-1 Safety events, per-model efficiency bars, Machine and VRAM Guard, Session Task Feed, and Provenance Inspector" src="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/telemetry-dashboard-light.svg">
</picture>

- **In Antigravity:** open **Fusion Bridge** from the side-pane `+` menu or left sidebar (or call `fusion_status` / `/fusion-stats`).
- **In any terminal:**

```bash
npx -y fusion-bridge@latest stats --session
npx -y fusion-bridge@latest stats --days 7
npx -y fusion-bridge@latest stats --all --json
```

---

## Smart routing and cross-family critique

Before sending a prompt, `fusion-bridge` strips lockfiles, checks the small-tier context window, tries your `$0.00` local tier first, and escalates at most twice:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/routing-critique-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/routing-critique-light.svg">
  <img width="100%" alt="Flowchart showing context-floor check, $0.00 local fast tier, max-2 escalation, and structured arbitration returning verification_needed true" src="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/routing-critique-light.svg">
</picture>

Every response includes `backend_used`, `tier`, `escalated`, `redactions_applied`, and `verification_needed: true`. Your host agent should verify cited file paths and run local tests before accepting a change.

---

## Starter presets (`~/.config/fusion-bridge/config.json`)

| Preset | Spend default | Best for |
| :--- | :--- | :--- |
| `local-only` (default) | `$0.00` | Air-gapped loopback inference (`llama-server`, Ollama, LM Studio, vLLM). Never sends data off your machine. |
| `budget-hybrid` | Capped | Local-first routing with up to two escalation hops to low-cost or frontier cloud APIs. |
| `cloud-multi-model` | Capped | GPU-less machines routing across `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, or `GROQ_API_KEY`. |
| `research-multicloud` | Capped | Enables CLI or HTTP compute adapters (`fusion_dispatch`) alongside local and cloud models. |

---

## Deterministic Layer-1 safety stack

Every safety gate runs in Node.js code before dispatch instead of asking an LLM to police itself:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/safety-stack-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/safety-stack-light.svg">
  <img width="100%" alt="Six compensating Layer-1 Node.js safety gates: Secret Redaction, Privacy Airlock, Hard Budget Cap, Hardware and VRAM Guard, SSRF and Redirect Block, and Injection Fence and Path Guard" src="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/safety-stack-light.svg">
</picture>

---

## Frequently asked questions

<details>
<summary>Does fusion-bridge spend my cloud API keys automatically?</summary>

No. Unconfigured installs default to `local-only` with `max_cost_usd: 0.0`. Paid cloud providers only run when you pick a cloud or hybrid preset or set a spend cap.

</details>

<details>
<summary>Why is fusion_dispatch missing from my tool list?</summary>

`fusion_dispatch` is adapter-activated. It appears in `tools/list` only after you enable at least one CLI or HTTP compute adapter in `~/.config/fusion-bridge/config.json` (see [adapters/examples/README.md](adapters/examples/README.md)).

</details>

<details>
<summary>What happens in offline or air-gapped mode?</summary>

In `local-only` or `--offline` mode, `fusion-bridge` blocks all non-loopback network calls, including daily npm update checks, and routes strictly to `127.0.0.1` or `localhost` inference servers.

</details>

---

## Documentation and contributing

- [Documentation hub](docs/README.md) and [interactive workbench](https://gordongeraghty.github.io/fusion-bridge/)
- [Quick start](docs/quick-start.md), [Provider cookbook](docs/providers.md), [Configuration](docs/configuration.md), [CLI and MCP reference](docs/cli-reference.md), and [Troubleshooting](docs/troubleshooting.md)
- [Universal host agent guide](AGENTS.md) and [Community recipes](recipes/README.md)
- [Compute adapter templates](adapters/examples/README.md) and [`llama-server` router example](examples/llama-server/llama-models.ini.example)
- [Architecture specification](docs/ARCHITECTURE.md), [Security and portability audit](docs/SECURITY_AND_PORTABILITY.md), and [Security policy](SECURITY.md)
- [Contributing](CONTRIBUTING.md) and [MIT License](LICENSE)
