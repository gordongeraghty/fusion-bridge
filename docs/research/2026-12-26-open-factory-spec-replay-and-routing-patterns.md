# Open Factory Spec v0.2.0 Replay Benchmark and Scorer Patterns

> **Status:** Reference evaluation (2026-12-26). Preserves all `fusion-bridge` non-negotiable invariants: `"dependencies": {}`, `local-only` `$0.00` default (`max_cost_usd: 0.0`), deterministic Layer-1 safety in Node.js, and on-demand `stdio` MCP execution.

This note records which ideas from the MIT-licensed [Open Factory Spec (OFS) v0.2.0](https://github.com/warpdotdev/open-factory-spec) and [warp-factory-examples](https://github.com/warpdotdev/warp-factory-examples) fit `fusion-bridge`, and which hosted [Warp Factories](https://docs.warp.dev/factories/) behaviors remain out of scope.

## 1. Architectural Comparison

Warp Factories is a cloud platform that runs remote agent sandboxes across repository webhooks and chat triggers (`$3.00` to `$3.50` per agent hour plus model API spend, or `$250/month` on the Scale plan for third-party harnesses such as Claude Code and Codex). By contrast, `fusion-bridge` runs locally over `stdio` inside an existing host session (Antigravity, Claude Code, Cursor, Windsurf, or Codex) and offloads bounded subtasks and cross-family critiques to local GPUs at `$0.00`.

Although the execution models differ, OFS `v0.2.0` formalizes four clean, MIT-licensed patterns in Draft 2020-12 JSON Schema that map directly to `fusion-bridge` routing and evaluation:

| OFS `v0.2.0` Component | OFS Schema Rule | Applicable `fusion-bridge` Surface |
| :--- | :--- | :--- |
| **Replay Benchmark Suites** (`benchmarks/<suite>/suite.yaml` + `tasks/<task>.yaml`) | Pins `startingRepoRefs` to exact `40`-character hex commit SHAs and compares named `configurations` (`worker` + `model` / `harness` overrides) across identical tasks. | Offline routing benchmarks comparing `tier: "fast"` vs `tier: "deep"` local `llama-server` / Ollama presets on real historical diffs and file-packing tasks. |
| **Classification Scorers** (`scorers/<slug>/scorer.md`) | Isolates `scorerDefaults` from `workerDefaults` (scorers never inherit the worker's model) and requires `>= 2` classification `labels` split across `passingScore`. | `fusion_critique` (`VERIFIED`, `VERIFIED_WITH_CAVEATS`, `REFUTED`): reinforces keeping critic model selection independent from the primary generator family. |
| **Task-Scoped Model Routers** (`routers/<name>.yaml`) | Declarative task-category descriptions route narrow UI, docs, or log-triage tasks to cheaper/faster models while keeping architecture changes on frontier models. | `capability_router.mjs` and `difficulty.mjs`: informs deterministic static-signal routing without adding an LLM classifier hop. |
| **Strict Core + `x-` Extensions** (`additionalProperties: false` + `^x-`) | Core config rejects unknown keys to catch typos early, while allowing tool-specific `x-*` extension objects. | Future benchmark fixture or adapter manifests without breaking `schema_version: 1` `config.json` compatibility. |

## 2. Candidate `$0.00` Enhancements for `fusion-bridge`

### 2.1 Deterministic Replay Benchmark Fixtures (`test/benchmarks/` or `scripts/`)

OFS separates a benchmark **suite** (`configurations` matrix + `correctnessScorer`) from immutable **task** files (`title`, `prompt`, `successCriteria`, `startingRepoRefs` pinned to `40`-char commit SHAs). Adopting a lightweight JSON equivalent in `scripts/` (pure Node.js stdlib, zero npm packages) would let maintainers replay historical `fusion_delegate` and `fusion_critique` tasks across local GGUF quantizations and speculative-decoding flags (`draft-mtp` vs `ngram-mod`) and compare:

1. **Verdict accuracy and anchor fidelity** against known ground-truth defects.
2. **Effective prompt/completion latency** and VRAM stability across consecutive runs.
3. **Frontier cost avoided** (`ledger.mjs` token-floor parity) per completed task.

### 2.2 Explicit Sandbox Credential Boundary Documentation

Warp's [Factory security documentation](https://docs.warp.dev/factories/security/) highlights a critical distinction: while first-party cloud agents keep provider API keys outside the execution container, third-party cloud harnesses (`claude`, `codex`, `pi`) receive provider keys or custom gateway tokens inside the runner environment where same-user processes can read them.

`fusion-bridge` already prevents prompt secret leaks via Layer-1 `redact.mjs` and `airlock.mjs` and keeps `local-only` mode airgapped (`max_cost_usd: 0.0`). Documenting this credential-boundary advantage clarifies why running local `stdio` offload + Layer-1 pre-dispatch redaction is safer for secret-adjacent workspaces than shipping repository checkouts and harness API keys into shared third-party cloud sandboxes.

## 3. Explicit Non-Goals (What `fusion-bridge` Leaves Behind)

- **No hosted cloud runner orchestration or resident webhook daemon:** `fusion-bridge` stays an on-demand local `stdio` MCP server, not a webhook-driven CI/CD daemon.
- **No YAML parser dependency:** OFS uses YAML + Markdown frontmatter; any `fusion-bridge` benchmark manifest must use standard JSON (`.json`) so `package.json` keeps `"dependencies": {}`.
- **No LLM-based router hop:** Unlike prompt-evaluated cloud routers that spend an extra inference call to classify a task, `fusion-bridge` keeps routing `< 1 ms` in deterministic Node.js code (`difficulty.mjs` and `capability_router.mjs`).

## 4. References

- [Open Factory Spec (`v0.2.0`, MIT)](https://github.com/warpdotdev/open-factory-spec)
- [Open Factory Spec JSON Schemas](https://github.com/warpdotdev/open-factory-spec/tree/main/schemas)
- [Warp Factory Examples (MIT)](https://github.com/warpdotdev/warp-factory-examples)
- [Warp Factories Security and Credential Boundaries](https://docs.warp.dev/factories/security/)
