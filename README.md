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
    <a href="https://glama.ai/mcp/servers/gordongeraghty/fusion-bridge"><img src="https://glama.ai/mcp/servers/gordongeraghty/fusion-bridge/badges/score.svg" alt="Fusion Bridge MCP server quality and maintenance score on Glama"></a>
    <a href="https://m8ven.ai/mcp/gordongeraghty/fusion-bridge?s=readme"><img src="https://m8ven.ai/badge/mcp/gordongeraghty/fusion-bridge" alt="M8ven Trust Score"></a>
    <a href="https://mcpservers.org/servers/gordongeraghty/fusion-bridge"><img src="https://mcpservers.org/badge.svg" alt="Listed on mcpservers.org"></a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/fusion-bridge"><img src="https://img.shields.io/npm/dm/fusion-bridge?color=1d5fa7&label=npm%20downloads" alt="npm downloads per month"></a>
    <a href="https://www.npmjs.com/package/fusion-bridge"><img src="https://img.shields.io/npm/dt/fusion-bridge?color=1d5fa7&label=total%20downloads" alt="npm total downloads"></a>
    <a href="https://github.com/gordongeraghty/fusion-bridge"><img src="https://img.shields.io/github/stars/gordongeraghty/fusion-bridge?style=flat&color=1d5fa7" alt="GitHub stars"></a>
    <a href="https://github.com/gordongeraghty/fusion-bridge/commits/main"><img src="https://img.shields.io/github/last-commit/gordongeraghty/fusion-bridge?color=1d5fa7" alt="Last commit"></a>
  </p>
  <p>
    <strong>Install in:</strong>
    <a href="https://cursor.com/en/install-mcp?name=fusion-bridge&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImZ1c2lvbi1icmlkZ2VAbGF0ZXN0Il19"><img src="https://img.shields.io/badge/Cursor-one--click%20install-1d5fa7?logo=cursor&logoColor=white" alt="Install in Cursor"></a>
    <a href="https://vscode.dev/redirect/mcp/install?name=fusion-bridge&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22fusion-bridge%40latest%22%5D%7D"><img src="https://img.shields.io/badge/VS%20Code-one--click%20install-1d5fa7" alt="Install in VS Code"></a>
    <a href="#30-second-setup"><img src="https://img.shields.io/badge/Claude%20Code-install-1d5fa7?logo=claude&logoColor=white" alt="Install in Claude Code"></a>
    <a href="#30-second-setup"><img src="https://img.shields.io/badge/Antigravity-install-1d5fa7" alt="Install in Antigravity"></a>
    <a href="#30-second-setup"><img src="https://img.shields.io/badge/Windsurf-install-1d5fa7?logo=windsurf&logoColor=white" alt="Install in Windsurf"></a>
    <a href="#30-second-setup"><img src="https://img.shields.io/badge/Codex-install-1d5fa7" alt="Install in Codex"></a>
  </p>
</div>

Fusion Bridge is a local `stdio` MCP server for **Antigravity, Claude Code, Cursor (Grok Build), Windsurf, Codex, and OpenCode** on Windows, macOS, and Linux. It gives your coding agent a second, cheaper pair of hands: bulk file reads, long logs, and second-opinion reviews go to a model on your own computer (`llama-server`, Ollama, LM Studio, vLLM), and your agent gets back a short answer to check. Safety checks run in Node.js code before any data leaves your computer.

Without a config file, it detects your GPU and local model servers and stays in `$0.00` `local-only` mode.

<p align="center">
  <img src="./docs/assets/demo-quickstart.gif" width="100%" alt="17-second Fusion Bridge demo with example data: an offline doctor check that passes, the dashboard Today page, an offload request to review before you send it, the details of one run, and the stats --session output">
</p>

## Start in 60 seconds

1. **Connect it.** Use the name of your app: `claude-code`, `cursor`, `codex`, `antigravity`, `gemini-cli`, or `opencode`. Setup writes the app's file, or gives you one line to run. It stays local and spends nothing.

   ```bash
   npx -y fusion-bridge@latest init --host claude-code
   ```

2. **Check the safety gates.** This runs offline. Look for `ok=true | PASS`.

   ```bash
   npx -y fusion-bridge@latest doctor --offline
   ```

3. **Restart your host, then paste this into the chat:**

   ```text
   Check fusion_status and explain my GPU headroom, active preset, local models, and which cloud providers allow internal vs public repos.
   ```

You need Node.js 18 or newer. To run tasks for `$0.00`, you also need a local model server. No GPU? See [the hardware table](#who-is-this-for-hardware-requirements).

## What Fusion Bridge solves

Cloud coding agents charge for every token. Their prompt window fills fast when they read large files, logs, or boilerplate.

Sending private code, `.env` files, or API keys to external servers creates a leak risk. Many MCP tools also pull in large npm dependency trees, require cloud accounts, or ask an LLM prompt to enforce safety rules.

A single model can also miss its own bugs or invent file paths and functions. Fusion Bridge solves these problems locally before your prompt leaves your machine.

## Who is this for? (Hardware requirements)

Most standard laptops (8 GB RAM, integrated graphics) cannot run local 12B+ coding models fast enough to be pleasant. Be honest about your hardware before choosing a preset:

| Hardware profile | Recommended setup | What to expect |
| :--- | :--- | :--- |
| Apple Silicon (`16 GB+` unified memory; `32 GB+` for 26B to 27B critique models) or discrete NVIDIA/AMD GPU (`8 to 12 GB+` VRAM, such as the benchmarked RTX 5070 Laptop GPU with `12 GB` VRAM) | Default `$0.00` `local-only` mode with `llama-server` or Ollama | Fast local `file_paths` packing, log summaries, and cross-family diff reviews at `$0.00` API spend |
| Tight local hardware (`8 GB` VRAM or `16 GB` RAM) | Small `4B to 8B` quantized local models | Fine for log triage and boilerplate, but expect more hallucinations (every reply sets `verification_needed: true`) |
| Thin-and-light laptop or no local GPU | Opt-in `cloud-multi-model` preset (`max_cost_usd: 2.0`) | Skips slow CPU-only inference while keeping Layer-1 secret redaction, `file_paths` packing, and cross-family critiques under a hard spend cap |

## Why use Fusion Bridge

| Benefit | How Fusion Bridge does it |
| :--- | :--- |
| Private by default, with no training | In default `local-only` mode, Fusion Bridge talks only to servers on your computer (`127.0.0.1` or `localhost`). It does not train models, send analytics, or make external network calls in `local-only` or `--offline` mode. |
| Zero runtime dependencies | `package.json` sets `dependencies: {}` and uses only built-in Node.js 18+ APIs. You do not install third-party packages at runtime. |
| Zero surprise cloud bills | Default `max_cost_usd` is `$0.00`. Fusion Bridge ignores cloud API keys unless you pick a hybrid or cloud preset and set a spend limit. |
| Safety checks run in code | Node.js code checks every request. It removes known patterns of private keys, tokens, and secrets from text sent off your computer. By default it also stops a cloud call when it finds one. It cannot scan images, so they stay off the cloud unless you mark the call `public` or set `allow_cloud_images: true`. It blocks unsafe URLs and redirects, and keeps file reads inside your workspace. Set `redact_always: true` in `config.json` to remove secrets from local model calls too. |
| Smaller host prompts and clear savings | Passing `file_paths` lets Fusion Bridge read and pack workspace files locally so raw file text stays out of your main agent prompt. The local ledger (`~/.config/fusion-bridge/ledger.jsonl`), the `stats` command, and the dashboard show estimated dollar savings, avoided tokens, and model usage. |
| Safe on laptops and single GPUs | It checks free VRAM, free RAM, battery power, and GPU temperature before local work starts. On one GPU, batch tasks run one at a time so your computer does not freeze. |
| Second opinion with mandatory checks | `fusion_critique` asks a second model to review diffs or plans and sets `verification_needed: true` on every reply so your main agent still checks real files and runs tests. |

### BYOK with data-retention and ZDR guards

BYOK means "bring your own key". ZDR means "zero data retention": the provider does not store your prompts. You say how each provider treats data, and Node.js code enforces it before every call:

- `data_retention: "zdr"` or `"no_training"` marks a provider eligible for `internal` workspace requests (even at `$0.00` on free tiers that prohibit model training).
- `data_retention: "trains_or_logs"` (and any free provider without an explicit policy) defaults to `public_only: true` and is blocked on `internal` requests.
- On OpenRouter (`openrouter.ai`), `enforce_zdr: true` adds `provider: { zdr: true, data_collection: "deny" }` on the wire, and `data_retention: "no_training"` adds `provider: { data_collection: "deny" }`.
- `confidential`, `local_only`, detected secrets, and uninspected images stay blocked from every cloud provider, including ZDR endpoints.

### How Fusion Bridge helps with cross-model caching

Your main agent sends its whole conversation to the model again on every turn. If it reads a large log once, you pay for that log on each later turn, at the full or the cached price.

- **Files stay out of the conversation.** With `file_paths`, Fusion Bridge reads the files itself. Your main agent sees only the short result, so its own prompt cache stays small.
- **Your local model stays warm.** `llama-server` can reuse work from an earlier prompt that starts the same way, and parallel sessions share one server.
- **Cloud keys follow your privacy rules.** Private work never goes to providers marked `trains_or_logs` or `public_only`. A paid provider with no mark is treated as `no_training`, so mark each one.

The live dashboard shows the tokens and dollars this saves. It refreshes every 10 seconds from the last hardware reading, so a refresh normally starts no GPU probe or other process. For the settings, see [Architecture](docs/ARCHITECTURE.md#8-cross-model-caching--context-economy).

### Friendly starter prompts (copy into your agent)

**Check your setup:**

```text
Check fusion_status and explain my GPU headroom, active preset, local models, and which cloud providers allow internal vs public repos.
```

**Keep large files out of the conversation:**

```text
Use fusion_delegate with file_paths to summarize src/ and list risks without pasting raw file contents into my main prompt cache.
```

**Get a second opinion on a diff:**

```text
Run fusion_critique on my staged diff across correctness and security lenses, then verify every cited file and line number directly.
```

**Add free cloud keys safely:**

```text
Run fusion-bridge services list and show me how to enable Groq ZDR and OpenRouter ZDR in config.json while keeping max_cost_usd at 0.0.
```

## Start here

| Your situation | Read this | Done when |
| :--- | :--- | :--- |
| Setting up Fusion Bridge for the first time | [Quick start](docs/quick-start.md) | `npx -y fusion-bridge@latest doctor --offline` passes and your agent sees `fusion_status`. The full `doctor` also needs a running local server or a ready cloud provider |
| Trying the interactive config builder and safety simulator | [Interactive docs workbench](https://gordongeraghty.github.io/fusion-bridge/) | You copy your host JSON and test a routing scenario |
| Connecting `llama-server`, Ollama, LM Studio, vLLM, or cloud keys | [Provider cookbook](docs/providers.md) | `fusion_status` lists your backend as reachable |
| Changing presets, spend limits, or VRAM thresholds | [Configuration reference](docs/configuration.md) | `~/.config/fusion-bridge/config.json` validates with zero errors |
| Looking up CLI flags or MCP tool schemas | [CLI and MCP reference](docs/cli-reference.md) | You have the exact tool parameters and provenance fields |
| Reading the dashboard or changing its settings | [Dashboard](docs/dashboard.md) | You know whether a model can run now and what to do if not |
| Fixing an error or missing `fusion_dispatch` tool | [Troubleshooting](docs/troubleshooting.md) | The check passes or you know which setting to update |

---

## How Fusion Bridge works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/architecture-light.svg">
  <img width="100%" alt="How Fusion Bridge routes tasks safely from your host agent through the Layer-1 Safety Gate to local inference, opt-in cloud providers, or compute adapters" src="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/architecture-light.svg">
</picture>

---

## 30-second setup

### One command (recommended)

```bash
npx -y fusion-bridge@latest init --host cursor
```

Use `claude-code`, `cursor`, `codex`, `antigravity`, `gemini-cli`, or `opencode`. When setup changes a file, it keeps your other servers and comments, saves the old file as `.bak`, and refuses a file that it cannot read. Add `--dry-run` to see the result first, or `--project` to set up only the current folder.

### By hand

Add `fusion-bridge` to your MCP host config. Your client pulls the latest release on restart:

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

| MCP host | What setup does, and where the config is |
| :--- | :--- |
| Antigravity | `init --host antigravity` prints the `agy mcp add` line. By hand, add the JSON above to `~/.gemini/config/mcp_config.json`, or install as a plugin with [plugin.json](plugin.json). |
| Claude Code | `init --host claude-code` prints the `claude mcp add` line. You can also install the plugin, which also adds the skills and subagents: run `/plugin marketplace add gordongeraghty/fusion-bridge`, then `/plugin install fusion-bridge@fusion-bridge`. |
| Cursor (Grok Build) and Windsurf | `init --host cursor` writes `~/.cursor/mcp.json`. By hand, paste the JSON above into `~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project) or `~/.codeium/windsurf/mcp_config.json`. |
| Codex | `init --host codex` prints the `codex mcp add` line. By hand, add `[mcp_servers.fusion-bridge]` with `command = "npx"` and `args = ["-y", "fusion-bridge@latest"]` to `~/.codex/config.toml`. |
| Gemini CLI | `init --host gemini-cli` prints the `gemini mcp add` line. By hand, add the JSON above to `~/.gemini/settings.json`. |
| OpenCode | `init --host opencode` writes `~/.config/opencode/opencode.jsonc`. Add `--dry-run` to preview it. OpenCode uses a different format from the JSON above. |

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

`fusion-bridge` registers four core tools. It adds `fusion_dispatch` when you enable a compute adapter:

| Task | MCP tool | What it does |
| :--- | :--- | :--- |
| Check GPUs, local servers, and savings | `fusion_status` | Checks NVIDIA, Apple Silicon, AMD, or CPU headroom, active preset, and session/7-day/all-time savings. It also opens the dashboard (`ui://fusion-bridge/dashboard.html`) in hosts that support MCP Apps. Circuit breakers need `verbose: true`. |
| Offload boilerplate, logs, or screenshots | `fusion_delegate` | Runs bounded `text` or `image` tasks with guarded `file_paths` offload, ephemeral `continuation_id`, structural `tier: "auto"` routing, `accept`/`constraints`, and optional `escalate: true`. |
| Review a diff or plan across model families | `fusion_critique` | Reviews diffs or guarded `file_paths` with `correctness`, `security`, `hallucination`, and `scope_drift` lenses, JSON arbitration, and `continuation_id` support. |
| Run parallel critiques or batch subtasks | `fusion_fanout` | Runs multiple tasks in one call. It runs in parallel in `cloud` privacy mode or on multi-GPU hosts, and one by one in all other cases. Calls with images run in parallel only on multi-GPU hosts. |
| Launch external GPU or cluster jobs | `fusion_dispatch` | Appears in `tools/list` only after you enable a CLI or HTTP adapter (Colab, Kaggle, Modal, RunPod, Slurm). |

You can also use the [/fusion-offload](skills/fusion-offload/SKILL.md), [/cross-critique](skills/cross-critique/SKILL.md), and [/fusion-stats](skills/fusion-stats/SKILL.md) skills, or send noisy searches and test runs to the [@repo-scout](agents/repo-scout.md) and [@test-runner](agents/test-runner.md) subagents.

### Deliberate constraints

- `fusion_dispatch` stays hidden from `tools/list` unless you enable a compute adapter, which keeps host tool-list token overhead small.
- Every tool response sets `verification_needed: true` so your main agent verifies cited file paths and runs tests before accepting local output.
- `fusion_fanout` runs tasks one at a time on a single local GPU to prevent out-of-memory errors and desktop freezes.

---

## Dashboard and savings CLI

`fusion-bridge` includes a dashboard (`ui://fusion-bridge/dashboard.html`) and a terminal `stats` command. The dashboard opens in hosts that support MCP Apps, so it depends on your host and its version. In Antigravity it also has its own side-pane and sidebar entries. If your host cannot show it, use `stats`.

The dashboard has four pages: **Today**, **Models & GPU**, **Runs & Critiques**, and **Safety & Policy**. It shows whether a model can run now, estimated savings, context kept out of your main model, recent runs, and calls with a secret, for one session, 7 days, or all time. See [Dashboard](docs/dashboard.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/telemetry-dashboard-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/telemetry-dashboard-light.svg">
  <img width="100%" alt="Fusion Bridge dashboard on the Today page, with example data. A page menu is on the left. The middle shows whether a model can run now, four cards (Saved, Context kept out, Ran on this PC, Calls with a secret), top models, and latest runs. Preset, Quick offload, and Critique controls are on the right." src="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/telemetry-dashboard-light.svg">
</picture>

In Antigravity, open **Fusion Bridge** from the side-pane `+` menu or left sidebar, or call `fusion_status` or `/fusion-stats`. In any terminal, run:

```bash
npx -y fusion-bridge@latest stats --session
npx -y fusion-bridge@latest stats --days 7
npx -y fusion-bridge@latest stats --all --json
```

---

## Reproducible local GPU benchmark

Measured locally on `Windows 11` with an `NVIDIA GeForce RTX 5070 Laptop GPU` (`12,231 MiB` VRAM, `10.0 / 11.9 GiB` in use while hot, `58°C`), `Intel Core Ultra 9 290HX Plus` (`24` cores), `ollama` (`32K` ctx), and `llama-server` (`65K` ctx) in `$0.00` `local-only` mode (`redact_always: true`). Across `26` audit events (`22` local GPU calls packing `1.42 MiB` of workspace `file_paths` plus `4` cloud-egress attempts blocked by the Layer-1 airlock):

| Backend & model | Tier / context | Calls | Effective prompt / completion tokens | Offloaded file bytes | Avg latency | Frontier saved (`$3/$15`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `ollama · gemma4:12b` | `fast · local` (`32K` ctx) | `12` | `192,988` / `5,174` (`198.2K`) | `733,098 bytes` | `29,176 ms` | `+$0.66` |
| `llama-server · gemma4-26b` | `fast · local` (`65K` ctx) | `6` | `136,367` / `182` (`136.5K`) | `511,633 bytes` | `34,724 ms` | `+$0.41` |
| `llama-server · qwen3.8-27b` | `deep · local` (`65K` ctx) | `4` | `54,509` / `159` (`54.7K`) | `218,028 bytes` | `25,602 ms` | `+$0.17` |
| `layer1-airlock` (cloud blocked) | `AIRLOCK_SECRET_DETECTED` | `4` | `0` (blocked pre-dispatch) | `22,632 bytes` | `0 ms` | `$0.00` (leak prevented) |

Session totals from `npx -y fusion-bridge@latest stats --session`: `478.6K` tokens kept out of the host prompt (`98.8%` context avoided), `$0.00` spent vs `$1.23` Standard Frontier baseline (`$3 / $15` per 1M tokens; `$2.06` on Flagship `$5 / $25`; `$6.17` on Deep Reasoning `$15 / $75`), `29` Layer-1 redactions, and `4` airlock blocks.

### Single-pass vs. multi-turn agent session savings

A coding agent replays its prompt history on every turn. Keeping `383,864` effective input tokens and `5,515` output tokens off the host prompt prevents repeated context billing across turns:

| Workload scope | Local GPU spend | Standard (`$3/$15`) | Flagship (`$5/$25`) | Deep Reasoning (`$15/$75`) |
| :--- | :--- | :--- | :--- | :--- |
| Measured 11-minute audit (`1` pass) | `$0.00` | `$1.23` | `$2.06` | `$6.17` |
| `15`-turn coding session (`50%` cache replay, `8x` input) | `$0.00` | `$9.30` | `$15.49` | `$46.48` |
| `20`-day active month (`2` sessions/day = `40` sessions) | `$0.00` | `$371.82` | `$619.70` | `$1,859.09` |

Formula for the `15`-turn projection: `(383,864 * 8 / 1,000,000) * input_rate + (5,515 / 1,000,000) * output_rate` (`1` uncached turn plus `14` turns at `50%` prompt-cache replay = `8x` input).

These commands check your install and show the figures for your own latest session. They do not run the benchmark again:

```bash
npx -y fusion-bridge@latest doctor --offline
npx -y fusion-bridge@latest stats --session
```

---

## Smart routing and cross-family critique

Before sending a prompt, `fusion-bridge` checks that it fits the model's context window. If a diff is too big, low-priority files such as lockfiles are dropped first. Other text that is too big, including files from `file_paths`, is cut in the middle. It tries your `$0.00` local tier first. If the call sets `escalate: true`, it can move to a stronger tier, up to two times by default:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/routing-critique-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/routing-critique-light.svg">
  <img width="100%" alt="Flowchart showing context-floor check, $0.00 local fast tier, max-2 escalation, and structured arbitration returning verification_needed true" src="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/routing-critique-light.svg">
</picture>

Every response includes `backend_used`, `tier`, `escalated`, `redactions_applied`, and `verification_needed: true`. Your host agent must check cited file paths and run local tests before accepting a change.

---

## Starter presets (`~/.config/fusion-bridge/config.json`)

| Preset | Spend default | Best for |
| :--- | :--- | :--- |
| `local-only` (default) | `$0.00` | Air-gapped loopback inference (`llama-server`, Ollama, LM Studio, vLLM). Never sends data off your machine. |
| `budget-hybrid` | `$0.50` cap per task | Local-first routing with up to two escalation hops to low-cost or frontier cloud APIs. |
| `cloud-multi-model` | `$2.00` cap per task | Computers without a GPU. The first `init` switches on OpenAI, Anthropic, and Gemini when it finds their API keys. Add OpenRouter, Groq, or NVIDIA with `fusion-bridge services enable`. |
| `research-multicloud` | `$5.00` cap per task | Allows CLI or HTTP compute adapters (`fusion_dispatch`) alongside local and cloud models. You still add each adapter yourself. |

---

## Deterministic Layer-1 safety stack

Every safety gate runs in Node.js code before dispatch instead of asking an LLM to check itself:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/safety-stack-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/safety-stack-light.svg">
  <img width="100%" alt="Six compensating Layer-1 Node.js safety gates: Secret Redaction, Privacy Airlock, Hard Budget Cap, Hardware and VRAM Guard, SSRF and Redirect Block, and Injection Fence and Path Guard" src="https://raw.githubusercontent.com/gordongeraghty/fusion-bridge/main/docs/assets/safety-stack-light.svg">
</picture>

### Privacy and outbound network scope

Fusion Bridge runs 100% locally over `stdio` with zero publisher servers and zero telemetry. See [PRIVACY.md](./PRIVACY.md) ([web docs](https://gordongeraghty.github.io/fusion-bridge/reference/privacy/)) for full details:

- **Default (`local-only`, `$0.00` cap):** Model traffic stays strictly on local loopback (`127.0.0.1` / `localhost`). Cloud metadata ranges (`169.254.0.0/16`, `100.64.0.0/10`) are hard-blocked by built-in SSRF validation.
- **Opt-In Hybrid/Cloud Presets:** Layer-1 secret-redacted prompts are sent only to provider endpoints you explicitly configure (`api.openai.com`, `api.anthropic.com`, `generativelanguage.googleapis.com`, `openrouter.ai`, `api.groq.com`, or your custom allowlisted HTTPS host).
- **Update Notice:** Outside `local-only` and offline modes, `fusion_status` and the `fusion-bridge status` command check `registry.npmjs.org` for a new version. A successful check is cached for 24 hours, and after a failed check it waits 1 hour before it tries again (disable anytime with `FUSION_DISABLE_UPDATE_CHECK=1` or `FUSION_OFFLINE=1`).

---

## Frequently asked questions

<details>
<summary>Does Fusion Bridge train models on my code or send telemetry?</summary>

No. Fusion Bridge does not train models and does not send usage data off your computer. All usage logs stay in `~/.config/fusion-bridge/ledger.jsonl` on your local disk.

</details>

<details>
<summary>Does fusion-bridge spend my cloud API keys automatically?</summary>

No. Unconfigured installs default to `local-only` with `max_cost_usd: 0.0`. A paid cloud provider runs only when you turn it on, use a hybrid or cloud `privacy_mode`, set `cloud_spend_opt_in: true`, and set a `max_cost_usd` above `0`. `init` and `services enable` can set these for you.

</details>

<details>
<summary>Why is fusion_dispatch missing from my tool list?</summary>

`fusion_dispatch` turns on only when you configure a compute adapter. It appears in `tools/list` after you enable at least one CLI or HTTP adapter in `~/.config/fusion-bridge/config.json` (see [adapters/examples/README.md](adapters/examples/README.md)). To run it, you also need `allow_adapters: true` and, for most adapters, a `privacy_mode` other than `local-only`. The `research-multicloud` preset sets both.

</details>

<details>
<summary>What happens in offline or air-gapped mode?</summary>

In `local-only` or `--offline` mode, `fusion-bridge` blocks all non-loopback network calls, including daily npm update checks, and routes strictly to `127.0.0.1` or `localhost` inference servers.

</details>

---

## Documentation and contributing

- [Documentation hub](docs/README.md) and [interactive workbench](https://gordongeraghty.github.io/fusion-bridge/)
- [Quick start](docs/quick-start.md), [Dashboard](docs/dashboard.md), [Provider cookbook](docs/providers.md), [Configuration](docs/configuration.md), [CLI and MCP reference](docs/cli-reference.md), and [Troubleshooting](docs/troubleshooting.md)
- [Universal host agent guide](AGENTS.md) and [Community recipes](recipes/README.md)
- [Compute adapter templates](adapters/examples/README.md) and [`llama-server` router example](examples/llama-server/llama-models.ini.example)
- [Architecture specification](docs/ARCHITECTURE.md), [Security and portability audit](docs/SECURITY_AND_PORTABILITY.md), [Privacy policy](PRIVACY.md), and [Security policy](.github/SECURITY.md)
- [Contributing](.github/CONTRIBUTING.md) and [MIT License](LICENSE)

---

## Registry and directory listings

- [Official MCP Registry](https://registry.modelcontextprotocol.io/) (`io.github.gordongeraghty/fusion-bridge`)
- [npm package](https://www.npmjs.com/package/fusion-bridge)
- [Glama MCP server listing](https://glama.ai/mcp/servers/gordongeraghty/fusion-bridge) (inspect tools, quality score, and test online)
- [M8ven Trust Index listing](https://m8ven.ai/mcp/gordongeraghty/fusion-bridge)
- [Grok Build Directory](https://grok-build.directory/plugins/fusion-bridge)
- [mcpservers.org listing](https://mcpservers.org/servers/gordongeraghty/fusion-bridge)
- [Serverdex listing](https://serverdex.io/server/io-github-gordongeraghty-fusion-bridge)

[![Fusion Bridge MCP server quality and maintenance score on Glama](https://glama.ai/mcp/servers/gordongeraghty/fusion-bridge/badges/card.svg)](https://glama.ai/mcp/servers/gordongeraghty/fusion-bridge)

[![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/gordongeraghty/fusion-bridge)

[![Fusion Bridge – listed on Serverdex](https://serverdex.io/brand/badge.svg)](https://serverdex.io/server/io-github-gordongeraghty-fusion-bridge?utm_source=badge)
