---
title: Community Recipes
description: Copy-pasteable workflow recipes for local-only dev, budget-hybrid escalation, multi-cloud critique, and compute adapters.
---

Five tested workflows built around `fusion-bridge` presets and MCP tools.

## Recipe 1: $0.00 local-first daily dev loop (`local-only`)

1. Run `fusion_status` to confirm discovered hardware headroom and local models.
2. Delegate read-only symbol tracing to `@repo-scout` and targeted checks to `@test-runner`.
3. Offload bounded drafting, log summaries, or test generation with `/fusion-offload` (`fusion_delegate` with `confidentiality: "local_only"`).
4. Run `/cross-critique` (`fusion_critique` with `lenses: ["correctness", "security"]`) before committing, then run your project's test suite.

## Recipe 2: Budget-hybrid escalation ladder (`budget-hybrid`)

1. Set your provider key (for example `OPENAI_API_KEY`) in the environment your MCP host uses. Then run `npx -y fusion-bridge@latest init --preset budget-hybrid` and `npx -y fusion-bridge@latest services enable openai --allow-cloud --opt-in-spend --max-cost-usd 0.5`. Changing only `active_preset` in the file does not turn on a cloud provider.
2. Call `fusion_delegate` with `accept`, `constraints`, `refuse_if_uncertain: true`, and `escalate: true`.
3. If the fast local tier refuses or exceeds its context window, `fusion-bridge` escalates up to `max_escalations: 2`.

## Recipe 3: GPU-less multi-cloud parallel critique (`cloud-multi-model`)

1. Export at least two distinct model-family API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, or `GROQ_API_KEY`) and run `npx -y fusion-bridge@latest init --preset cloud-multi-model`. Then turn on each provider with a tight cap, for example `npx -y fusion-bridge@latest services enable openai anthropic --allow-cloud --opt-in-spend --max-cost-usd 0.5`. Items run in parallel because this preset sets `privacy_mode: "cloud"`.
2. Invoke `fusion_fanout` with `mode: "critique"` across `correctness`, `security`, `hallucination`, and `scope_drift`.
3. Verify any findings empirically in the workspace before editing.

## Recipe 4: Long-running research and GPU compute bridge (`research-multicloud`)

1. Configure a CLI or HTTP adapter in `config.json` using the [Compute Adapters guide](/fusion-bridge/guides/compute-adapters/).
2. Call `fusion_dispatch` with `operation: "dispatch"` and `payload: { "dry_run": true, ... }` first to check the job and its cost against `max_cost_usd`. Then send the same payload with `"dry_run": false`.

## Recipe 5: Airlocked non-TTY OpenCode runner (`init --host opencode --project --offline`)

1. Preview and write a project-scoped `opencode.jsonc` with `FUSION_OFFLINE=1`: `npx -y fusion-bridge@latest init --host opencode --project --offline --dry-run` (drop `--dry-run` to write).
2. Pin `model` and `agents.title.model` to the same `llamacpp/*` model ID when running `llama-server --models-max 1`.
3. Run non-TTY single-shot commands with `CI=1 FORCE_COLOR=0 OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_DISABLE_LSP_DOWNLOAD=1 opencode run --standalone "..."`, then verify with `fusion-bridge doctor --offline`.
