---
title: Community Recipes
description: Copy-pasteable workflow recipes for local-only dev, budget-hybrid escalation, multi-cloud critique, and compute adapters.
---

Four tested workflows built around `fusion-bridge` presets and MCP tools.

## Recipe 1: $0.00 local-first daily dev loop (`local-only`)

1. Run `fusion_status` to confirm discovered hardware headroom and local models.
2. Delegate read-only symbol tracing to `@repo-scout` and targeted checks to `@test-runner`.
3. Offload bounded drafting, log summaries, or test generation with `/fusion-offload` (`fusion_delegate` with `confidentiality: "local_only"`).
4. Run `/cross-critique` (`fusion_critique` with `lenses: ["correctness", "security"]`) before committing, then run your project's test suite.

## Recipe 2: Budget-hybrid escalation ladder (`budget-hybrid`)

1. Set `"active_preset": "budget-hybrid"` and `"max_cost_usd": 0.5` in `~/.config/fusion-bridge/config.json`.
2. Call `fusion_delegate` with `accept`, `constraints`, `refuse_if_uncertain: true`, and `escalate: true`.
3. If the fast local tier refuses or exceeds its context window, `fusion-bridge` escalates up to `max_escalations: 2`.

## Recipe 3: GPU-less multi-cloud parallel critique (`cloud-multi-model`)

1. Export at least two distinct model-family API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, or `GROQ_API_KEY`) and set a tight `max_cost_usd`.
2. Invoke `fusion_fanout` with `mode: "critique"` across `correctness`, `security`, `hallucination`, and `scope_drift`.
3. Verify any findings empirically in the workspace before editing.

## Recipe 4: Long-running research and GPU compute bridge (`research-multicloud`)

1. Configure a CLI or HTTP adapter in `config.json` using the [Compute Adapters guide](/fusion-bridge/guides/compute-adapters/).
2. Run `fusion_dispatch` with `dry_run: true` first to validate routing and spend against `max_cost_usd`, then submit `dry_run: false`.
