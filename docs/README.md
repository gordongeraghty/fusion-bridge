# Fusion Bridge documentation

Fusion Bridge keeps your code private on your computer, needs zero runtime dependencies, and stops surprise cloud bills. Get your first local reply working with `doctor` first, then use the guides below to add cloud fallbacks, custom local models, or compute adapters.

## Start here

| Your situation | Read this | Done when |
| :--- | :--- | :--- |
| Setting up Fusion Bridge for the first time | [Quick start](quick-start.md) | `npx fusion-bridge doctor --offline` passes and your MCP host sees `fusion_status` |
| Connecting `llama-server`, Ollama, LM Studio, vLLM, or cloud keys | [Provider cookbook](providers.md) | `fusion_status` lists your local or cloud backend as reachable |
| Changing presets, spend caps, or VRAM limits | [Configuration](configuration.md) | `~/.config/fusion-bridge/config.json` validates with zero errors |
| Looking up CLI flags or MCP tool parameters | [CLI and MCP reference](cli-reference.md) | You have the exact tool schema and provenance fields |
| Fixing an error or missing tool | [Troubleshooting](troubleshooting.md) | The check passes or you know which setting to update |

## How-to guides

| Goal | Guide |
| :--- | :--- |
| Run a 5-minute first setup on Antigravity, Claude Code, Cursor (Grok Build), Windsurf, Codex, or OpenCode | [Quick start](quick-start.md) |
| Set up dual-model `llama-server` Router Mode or Ollama on your GPU | [Provider cookbook](providers.md) |
| Offload bounded subtasks from your primary agent (`/fusion-offload`) | [Fusion offload skill](../skills/fusion-offload/SKILL.md) |
| Run cross-family code and spec reviews (`/cross-critique`) | [Cross-critique skill](../skills/cross-critique/SKILL.md) |
| View session and all-time savings and model usage (`/fusion-stats`) | [Fusion stats skill](../skills/fusion-stats/SKILL.md) |
| Read the dashboard, switch presets, and test local servers | [Dashboard](dashboard.md) |
| Plug in Colab, Modal, RunPod, Slurm, or custom scripts (`fusion_dispatch`) | [Compute adapter templates](../adapters/examples/README.md) |
| Copy ready-made workflows for daily dev and research | [Community recipes](../recipes/README.md) |

## Reference and architecture

| Area | Document |
| :--- | :--- |
| Interactive setup builder, walkthrough, and safety simulator | [Interactive docs site](https://gordongeraghty.github.io/fusion-bridge/) |
| Architecture and capability routing design | [Architecture specification](ARCHITECTURE.md) |
| Zero-dependency roadmap (Phases 1 to 4 shipped in `v2.1`) and non-goals | [Improvement roadmap](ROADMAP.md) |
| `G1` through `G12` security and cross-OS audit | [Security and portability audit](SECURITY_AND_PORTABILITY.md) |
| Universal instructions for MCP host agents | [Host agent guide](../AGENTS.md) |
| Vulnerability reporting and Layer-1 guarantees | [Security policy](../.github/SECURITY.md) |
| Contributing adapters, recipes, or core fixes | [Contributing guide](../.github/CONTRIBUTING.md) |
