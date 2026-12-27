# Noise-Floor Replay Calibration and Token-Verbosity Gates

> **Status:** Reference architecture extension (2026-12-27). Extends `2026-12-26-open-factory-spec-replay-and-routing-patterns.md` while preserving all `fusion-bridge` non-negotiable invariants: `"dependencies": {}`, `local-only` `$0.00` default (`max_cost_usd: 0.0`), deterministic Layer-1 safety in Node.js, and on-demand `stdio` MCP execution.

This note captures two empirical evaluation rules from late-December 2026 industry disclosures and maps them onto `fusion-bridge` offline routing benchmarks and local GGUF preset selection.

## 1. External Empirical Findings (December 2026)

1. **Run-to-Run Noise Floors in Agentic Replay Loops ([Perplexity Engineering, 23 Dec 2026](https://www.perplexity.ai/hub/blog/how-perplexity-made-sessions-faster)):**
   High-velocity agent optimization workflows (`37%` faster SPA session switching, `>55%` lower code revert rates as reported by [The New Stack](https://thenewstack.io/perplexity-agents-faster-sessions/)) rely on building a persistent replay harness, measuring run-to-run baseline variance across alternating trials (`N >= 6`) **before** testing changes, and evaluating strictly one isolated variable per run.
2. **Reasoning Token-Verbosity Tax vs. Headline Index Rank ([MLQ.ai / Artificial Analysis, 25 Dec 2026](https://mlq.ai/news/ant-releases-open-weight-ling-33-flash-a-560b-model-with-1m-context/)):**
   Ant Group's MIT-licensed `Ling-3.3-flash` (`560B` total / `25B` active MoE) ranked No. 2 among `>150B` open-weight models on the Artificial Analysis Intelligence Index v5.1.1 (score `41` vs `30` group median), yet consumed **`195,000` output tokens per task against a `134,000` group median** (`+45.5%` higher output volume). Secondary coding benchmarks on the model card modified `32/87` `SkillsBench` and `28/108` `Toolathlon` tasks and executed inside Claude Code as the agent harness.
3. **Targeted RL Post-Training on Small Dense Models ([Notebookcheck / Japan NII, 26 Dec 2026](https://www.notebookcheck.net/Japan-s-new-8B-AI-model-fits-into-a-5-5-GB-download.1488763.0.html)):**
   NII's Apache-2.0 `LLM-jp-4.2 8B Thinking` (`5.5 GB` 4-bit GGUF) improved composite scores from `55.45` to `67.14` (surpassing NII's prior `33B` model at `65.16`) via targeted math and bug-fix RL, while still trailing `Qwen3.5-9B` on pure reasoning.

## 2. Design Implications for `fusion-bridge` Offline Replay Benchmarks

When implementing the zero-dependency stdlib replay runner (`scripts/run_replay_bench.mjs`), add two metrics alongside SHA-pinned task parity and isolated judge models:

| Metric / Gate | Definition | Why It Matters on Single-GPU Local Hosts |
| :--- | :--- | :--- |
| **Noise-Floor Gate (`baseline_iqr_ms` & `min_trials: 6`)** | Execute `N >= 6` serialized (`parallel = 1`) alternating trials per configuration before comparing candidate GGUF presets or speculative decoding flags (`ngram-mod` vs `draft-mtp`). Treat latency deltas within `1.0 * IQR` as ties. | Prevents Windows WDDM page-cache jitter or thermal boost variance from misclassifying noisy quantization tweaks as speedups. |
| **Verbosity Tax Ratio (`output_tokens / median_baseline_tokens`)** | Record total completion + reasoning tokens emitted per replay task and compute `effective_seconds_per_verified_fix` rather than raw `tokens/sec` alone. | A model decoding at `60 tok/s` that emits `2.0x` excess thinking tokens loses in wall-clock turnaround and exhausts single-slot VRAM KV cache faster than a concise model at `45 tok/s`. |
| **Fixed-Harness Isolation** | Benchmark candidate local models strictly through `fusion-bridge` tool schemas (`fusion_delegate` / `fusion_critique`) on unmodified upstream tasks. | Eliminates external agent-harness confounding when comparing open-weight GGUF candidates. |

## 3. Verification Commands

Documentation additions under `docs/research/` require zero runtime code changes and validate cleanly with:

```bash
node --test test/docs_sync.test.mjs test/contracts.test.mjs
```
