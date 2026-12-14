# Fusion Bridge (`fusion-bridge` v2.0)

> **Zero-dependency, cross-OS, host- and model-family-agnostic task, critique, and compute routing MCP bridge.**

`fusion-bridge` is a free, open-source Node.js 18+ local `stdio` MCP server that runs **100% locally on your machine** (`$0.00` developer hosting). It works with any MCP-compatible host — **Antigravity, Claude Code, Cursor, Windsurf, Codex**, and custom clients — across **Windows, macOS, and Linux**.

If you skip configuration completely, `fusion-bridge` auto-discovers your local hardware and inference servers and defaults safely to **`$0.00` local-first mode** — it never silently spends paid API keys.

---

## Quickstart (30 Seconds)

### Option A: Seamless Auto-Updating `v2.x` (Recommended)

Add `fusion-bridge` to your MCP host config using `npx -y fusion-bridge@2`. Your client automatically picks up `v2.x` fixes and improvements on restart without crossing `v3` breaking boundaries:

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

### Option B: Pinned / Offline Opt-Out

Prefer an exact pinned version or air-gapped environment? Install globally once and invoke the binary directly:

```bash
npm install -g fusion-bridge@2.0.0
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

*(The cached once-per-day non-blocking update check in `fusion_status` automatically disables itself in offline / `local-only` mode.)*

### Optional 30-Second Onboarding & Live Self-Test

```bash
# 1. Discover hardware, local models, and API key presence; write ~/.config/fusion-bridge/config.json
npx fusion-bridge init

# 2. Run a 15-second live safety, redaction, airlock, and connectivity self-test
npx fusion-bridge doctor

# Air-gapped / offline verification (no network calls)
npx fusion-bridge doctor --offline
```

`init` is completely optional and re-runnable at any time (for hardware upgrades, new VMs, or adding adapters).

---

## Four Primary Workflows

1. **Budget Developer Routing:** Route routine tasks to `$0.00` local models (`llama-server`, Ollama, LM Studio, vLLM) or low-cost tiers and escalate to frontier models only when needed.
2. **Long-Running Research Bridging:** Pair local sessions with external GPU compute backends (Colab, Kaggle, Modal, RunPod, Slurm, or custom scripts) via pluggable CLI/HTTP adapters — zero vendor lock-in in core.
3. **Cross-Model Critique (`/cross-critique`):** Get anti-hallucination second opinions across distinct model families using adversarial refutation lenses (`correctness`, `security`, `hallucination`, `scope_drift`) and built-in structured JSON arbitration.
4. **Everyday Subtask Auto-Offload (`/fusion-offload`):** Peel off bounded subtasks — drafting, extraction, log triage, summarization, and image/screenshot inspection — from your primary frontier agent.

---

## Starter Presets (`~/.config/fusion-bridge/config.json`)

User configuration lives outside the npm package in `~/.config/fusion-bridge/config.json` (`schema_version: 1`) with 4 built-in starter presets:

| Preset | Spend Default | Description |
| :--- | :--- | :--- |
| **`local-only`** *(default)* | `$0.00` | Air-gapped loopback inference only (`llama-server`, Ollama, LM Studio, vLLM). Never sends data off-machine. |
| **`budget-hybrid`** | Capped | Local-first routing with controlled escalation (`max_escalations: 2`) to low-cost or frontier cloud APIs. |
| **`cloud-multi-model`** | Capped | Designed for GPU-less machines routing across cloud providers (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`). |
| **`research-multicloud`** | Capped | Enables plugged-in CLI/HTTP compute adapters (`fusion_dispatch`) alongside local and cloud models. |

---

## MCP Tool Surface

`fusion-bridge` exposes **4 core tools + 1 adapter-activated tool**:

| Tool | Purpose |
| :--- | :--- |
| **`fusion_status`** | Live hardware/GPU discovery (NVIDIA, Apple Silicon, AMD, CPU-only), backend capabilities, headroom, active preset, local Savings & Health Scorecard, circuit-breaker state, and read-only tuning hints. |
| **`fusion_delegate`** | Bounded subtask offload (`text` + `image`) with self-contained contracts (`accept`, `constraints`, `refuse_if_uncertain`), small-tier context-floor guard, smart context packing, and optional cheap-first `escalate: true` ladder. |
| **`fusion_critique`** | Cross-family adversarial verifier with refutation lenses (`correctness`, `security`, `hallucination`, `scope_drift`), structured JSON verdicts (`VERIFIED` / `VERIFIED_WITH_CAVEATS` / `REFUTED`), and built-in arbitration. |
| **`fusion_fanout`** | Parallel multi-lens critiques or batch subtasks in one MCP call — concurrent on cloud/multi-GPU, safely queued on single-GPU local hosts. |
| **`fusion_dispatch`** *(adapter-activated)* | Dispatches heavy/async compute jobs to configured CLI or HTTP adapters. Only appears in `tools/list` when at least one adapter is configured. |

Every tool response includes provenance metadata (`backend_used`, `tier`, `escalated`, `redactions_applied`, `verification_needed: true`) so host agents treat outputs as claims to verify. See [AGENTS.md](AGENTS.md) for the universal host agent guide.

---

## Deterministic Layer-1 Safety Gates

All safety boundaries are enforced in deterministic Node.js code before any dispatch (never delegated to an LLM):

- **Expanded Secret Redaction & Privacy Airlock:** Strips `.env*` diffs, private keys, DB connection URIs, JWTs, Stripe, Slack, Hugging Face, OpenAI, GitHub, AWS, Google, and Bearer tokens. Blocks cloud egress when unredacted secrets or `local_only` / `confidential` markers are detected.
- **Hard Budget Caps:** Enforces `max_cost_usd` (`0.0` by default) and refuses paid providers unless opted in.
- **Cross-OS Hardware & VRAM Guards:** Checks live free VRAM/unified memory across NVIDIA (`nvidia-smi`), Apple Silicon (`sysctl`), AMD (`rocm-smi`), or graceful CPU-only fallback.
- **SSRF & Redirect Protection:** Validates all base URLs (HTTPS required for non-loopback) and sets `redirect: "error"` on every `fetch()`.
- **Two-Way Prompt-Injection Fencing & Path-Traversal Guard:** Fences untrusted inputs/outputs in randomized boundary tags and constrains local file/image paths to approved workspace boundaries.
- **Local-Only Observability:** Append-only local JSONL savings & health ledger with circuit breakers and zero remote telemetry.

---

## Included Assets, Plugins & Community Templates

- **Universal Host Guide:** [AGENTS.md](AGENTS.md)
- **Skills:** [skills/cross-critique/SKILL.md](skills/cross-critique/SKILL.md), [skills/fusion-offload/SKILL.md](skills/fusion-offload/SKILL.md)
- **Cross-OS Subagents:** [agents/repo-scout.md](agents/repo-scout.md), [agents/test-runner.md](agents/test-runner.md)
- **Host Manifests:** [plugin.json](plugin.json) & [mcp_config.json](mcp_config.json) (Antigravity), [.claude-plugin/plugin.json](.claude-plugin/plugin.json) (Claude Code)
- **Compute Adapter Templates:** [adapters/examples/README.md](adapters/examples/README.md) (`cli_adapter_template.py` + `http_adapter_template.mjs`)
- **Starter Recipes:** [recipes/README.md](recipes/README.md)
- **`llama-server` Router Example:** [examples/llama-server/llama-models.ini.example](examples/llama-server/llama-models.ini.example)

---

## Documentation & Contributing

- **Architecture & Product Spec:** [docs/VISION_V2.md](docs/VISION_V2.md)
- **Security & Portability Audit (`G1`–`G12`):** [docs/HANDOFF_V2_ROADMAP.md](docs/HANDOFF_V2_ROADMAP.md)
- **Contributing Adapters, Recipes & Fixes:** [CONTRIBUTING.md](CONTRIBUTING.md)
