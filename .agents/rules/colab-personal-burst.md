# Personal Google Colab Burst Boundary (`fusion-bridge`)

This rule governs personal paid Google Colab usage alongside `c:\GitHub\fusion-bridge`.

## 1. Allowed Single-Owner R&D & Benchmarks

- Personal paid Google Colab (`A100` / `L4` / `H100`) may be used strictly by the primary account holder for:
  - Reproducible `BENCHMARKS.md` reference runs (such as `Qwen3.8-27B` or `gemma4:26b` comparisons against local RTX 5070 `127.0.0.1:11434` Ollama and `127.0.0.1:8080` `llama-server`).
  - Personal, single-owner `fusion_critique` evaluations against an ephemeral model server inside your own Colab session during active development, with immediate `delete_runtime(allowMissing=True)` teardown on completion.

## 2. Hard Prohibitions for Public `fusion-bridge` Source & Docs

- **Zero Hosted Colab Proxy Mode:** Never add a feature, tutorial, or config template in `gordongeraghty/fusion-bridge` or its Starlight docs site instructing users to expose Google Colab as a persistent tunneled OpenAI API server for third parties or team sharing.
- **Zero Runtime Dependency Bloat:** `package.json` runtime `dependencies` must remain strictly `{}` (`0` dependencies). Never add Google OAuth or Colab SDK packages to `fusion-bridge`. Keep `google-colab` registered as a separate sibling MCP server (`https://colaboratory.googleapis.com/mcp`) in personal `mcp_config.json`.
- **No Tunnels or Shared Endpoints:** Never pair Colab with `ngrok`, `cloudflared`, `localtunnel`, `chisel`, or `frpc`, and never dispatch headless bursts when `compute_units_balance <= 5.0` (hard block at `0` CCU).

## 3. Mandatory Pre-Flight Airlock & Secret Redaction

- Enforce Layer-1 secret redaction (`FUSION_COLAB_REQUIRE_LAYER1_REDACTION=true`) and `CLIENT_RESTRICTED` repo airlocks (`FUSION_COLAB_BLOCK_RESTRICTED_REPOS`, a comma-separated list of folder names that you keep in `.agents/rules/*.local.md`, which git ignores) **before** any benchmark script or personal burst harness sends a git diff off `127.0.0.1`.

## 4. Local Benchmark Harness Notes (`BENCHMARKS.md`)

- When benchmarking local RTX 5070 (`127.0.0.1:11434` Ollama / `127.0.0.1:8080` `llama-server`) against a personal Colab burst (`Qwen3.8-27B`, `gemma4:26b`), record prompt token counts, latency, and cost deltas in reproducible local harness notes without modifying `package.json` `"files"` or adding Colab runtime coupling to `src/`.
