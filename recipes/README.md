# Fusion Bridge Community Recipes

Copy-pasteable workflow recipes built around the 4 core `fusion-bridge` presets and MCP tools. Every recipe works across Windows, macOS, and Linux with zero vendor lock-in.

---

## Recipe 1: `$0.00` Local-First Daily Dev Loop (`local-only`)

**Goal:** Keep routine exploration, boilerplate, and pre-commit critiques 100% local and air-gapped with zero cloud API spend.

- **Preset:** `local-only` (default when skipping `init`)
- **Local Stack:** Ollama (`http://127.0.0.1:11434`), `llama-server` Router Mode (`http://127.0.0.1:8080`, see [examples/llama-server/llama-models.ini.example](../examples/llama-server/llama-models.ini.example)), LM Studio, or vLLM. LM Studio and vLLM are off by default. `init` adds them if they are running. You can also turn them on with `npx fusion-bridge services enable lm-studio` or `npx fusion-bridge services enable vllm`.
- **Workflow:**
  1. Run `fusion_status` to confirm discovered hardware headroom and local models.
  2. Delegate read-only symbol tracing to `@repo-scout` and targeted checks to `@test-runner`.
  3. Offload bounded drafting, log summaries, or test generation with `/fusion-offload` (`fusion_delegate` with `task` and `confidentiality: "local_only"`).
  4. Run `/cross-critique` (`fusion_critique` with `lenses: ["correctness", "security"]` and `confidentiality: "local_only"`) before opening a PR.
- **Verification:** Confirm every cited finding against workspace files and run your project's test suite (`npm test`, `pytest`, `cargo test`, etc.).

---

## Recipe 2: Budget-Hybrid Escalation Ladder (`budget-hybrid`)

**Goal:** Use `$0.00` local models for 80%+ of routine subtasks and automatically escalate only hard or oversized payloads to a low-cost or frontier cloud model under a strict spend cap.

- **Preset:** `budget-hybrid` (configured via `npx fusion-bridge init`). Check that a cloud provider is on with `npx fusion-bridge services list`. If it is not, run `npx fusion-bridge services enable openai --allow-cloud --opt-in-spend --max-cost-usd 0.25`.
- **Sample `~/.config/fusion-bridge/config.json` excerpt:**
  ```json
  {
    "schema_version": 1,
    "active_preset": "budget-hybrid",
    "max_cost_usd": 0.25
  }
  ```
- **Workflow:**
  1. Call `fusion_delegate` with explicit `accept`, `constraints`, `refuse_if_uncertain: true`, and `escalate: true`.
  2. Layer 1 checks secret redaction, budget caps, and the small-tier context-floor guard before dispatch.
  3. If the fast local tier refuses or lacks context window, `fusion-bridge` escalates automatically (hard-capped at `max_escalations: 2`).
  4. Inspect `provenance.backend_used` and `provenance.escalated` in the response and check local savings anytime via `fusion_status`.

---

## Recipe 3: GPU-Less Multi-Cloud Parallel Critique (`cloud-multi-model`)

**Goal:** Run fast, independent multi-lens anti-hallucination critiques on a laptop or CI machine without a local GPU.

- **Preset:** `cloud-multi-model`
- **Setup:** Export at least two distinct model-family API keys (for example, `OPENAI_API_KEY` + `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` / `OPENROUTER_API_KEY`) and run `npx fusion-bridge init --preset cloud-multi-model`. Turn on each provider with `npx fusion-bridge services enable openai anthropic --allow-cloud --opt-in-spend --max-cost-usd 0.5`, and confirm them with `npx fusion-bridge services list`.
- **Workflow:**
  1. Assemble a redacted verification packet (diff + intent + test output; never `.env*` or secrets).
  2. Invoke `fusion_fanout` with `mode: "critique"` and `items` covering 3–4 refutation lenses (`correctness`, `security`, `hallucination`, `scope_drift`) so lenses execute concurrently across cloud backends.
  3. Review the built-in structured JSON arbitration (`VERIFIED` / `VERIFIED_WITH_CAVEATS` / `REFUTED`).
  4. Verify any `P0` or `P1` findings empirically in the repo before editing.

---

## Recipe 4: Long-Running Research & GPU Compute Bridge (`research-multicloud`)

**Goal:** Keep interactive coding and critique local (`$0.00`) while dispatching heavy training, evaluation sweeps, or batch media jobs to an external GPU backend (Modal, RunPod, Colab, Kaggle, or Slurm).

- **Preset:** `research-multicloud`
- **Setup:**
  1. Copy [`adapters/examples/cli_adapter_template.py`](../adapters/examples/cli_adapter_template.py) or [`adapters/examples/http_adapter_template.mjs`](../adapters/examples/http_adapter_template.mjs) and wire in your compute backend.
  2. Register the adapter under `adapters` in `~/.config/fusion-bridge/config.json`.
  3. Run `npx fusion-bridge doctor` to check that `probe` works. `doctor` does not test `dry_run`; step 2 of the workflow does.
- **Workflow:**
  1. Call `fusion_status` with `refresh: true` and check that the adapter shows `probed.ok: true` and that `fusion_dispatch` is registered.
  2. Call `fusion_dispatch` with `operation: "dispatch"` and `payload: { "dry_run": true, ... }` first to validate routing and estimated cost against `max_cost_usd`:
     ```json
     {
       "operation": "dispatch",
       "payload": {
         "task": "Run evaluation sweep",
         "dry_run": true,
         "max_cost_usd": 0.5
       }
     }
     ```
  3. Submit the real run with `operation: "dispatch"` and `payload: { "task": "Run evaluation sweep", "dry_run": false, "max_cost_usd": 0.5 }` and track the returned `job_id`.
  4. Feed resulting metrics/logs back through `fusion_critique` (`lenses: ["hallucination", "correctness"]`) before reporting conclusions.

---

## Recipe 5: Airlocked Non-TTY OpenCode Runner (`init --host opencode --project --offline`)

**Goal:** Wire a repository-scoped OpenCode v2 `opencode.jsonc` to local `fusion-bridge` in offline mode and run non-interactive single-shot commands safely from CI or agent shells.

- **Preset:** `local-only` with `FUSION_OFFLINE=1`
- **Setup:**
  ```bash
  # Preview project-scoped OpenCode v2 config with FUSION_OFFLINE=1
  npx -y fusion-bridge@latest init --host opencode --project --offline --dry-run

  # Write ./opencode.jsonc atomically (preserves existing JSONC comments)
  npx -y fusion-bridge@latest init --host opencode --project --offline
  ```
- **Workflow:**
  1. Pin `model` and `agents.title.model` (or `small_model`) to the same `llamacpp/*` model ID when running `llama-server --models-max 1` to avoid VRAM swap thrashing.
  2. Run a non-TTY single-shot command with network fetches disabled:
     ```bash
     CI=1 FORCE_COLOR=0 OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_DISABLE_LSP_DOWNLOAD=1 opencode run --standalone "Run fusion_status and summarize local headroom."
     ```
- **Verification:** Run `npx -y fusion-bridge@latest doctor --offline` and confirm the `OpenCode Host MCP Config` check passes with zero syntax or pinning issues.

---

## Contributing a New Recipe

Want to share a workflow recipe? See [.github/CONTRIBUTING.md](../.github/CONTRIBUTING.md) and include:

1. **Goal** (1–2 sentences)
2. **Preset & Requirements** (local/cloud/adapter)
3. **Config or Prompt Snippet** (zero personal paths or secrets)
4. **Empirical Verification Step** (how the host agent confirms the output)
