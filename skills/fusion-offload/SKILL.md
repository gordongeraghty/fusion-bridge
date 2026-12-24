---
name: fusion-offload
description: >-
  Offloads bounded, self-contained subtasks (drafting, extraction, log triage,
  summarization, boilerplate, screenshot/image inspection, or parallel batch
  transforms) to local or lower-cost model tiers via fusion_delegate and
  fusion_fanout while preserving provenance checks and Layer-1 safety gates.
  Use when the user invokes /fusion-offload or asks to delegate routine work
  to save primary frontier quota and cost.
---
# Subtask Auto-Offload (`/fusion-offload`)

Use `fusion_delegate` and `fusion_fanout` to peel off bounded subtasks to `$0.00` local models or lower-cost tiers while keeping high-stakes judgment in the primary agent.

## 1. Decide What to Offload vs. Keep

- **Good candidates for offload (`fusion_delegate` / `fusion_fanout`):**
  - Drafting unit tests, docstrings, release notes, or repetitive boilerplate
  - Extracting structured JSON/tables from unstructured logs, traces, or prose
  - Summarizing verbose build failures, long diffs, or multi-file search hits
  - Single-file mechanical refactors with clear input/output contracts
  - Visual inspection of approved workspace screenshots or diagrams (`image` modality)
  - Parallel batch work across independent items via `fusion_fanout`
- **Keep in the primary frontier agent:**
  - Multi-file architectural design and subtle state/concurrency invariants
  - Security, cryptography, licensing, or access-control decisions
  - Tasks requiring interactive multi-step workspace exploration or command execution

## 2. Check Readiness (`fusion_status`)

- If you have not checked backend readiness in this session, call **`fusion_status`** to see discovered hardware (NVIDIA, Apple Silicon, AMD, or CPU-only), reachable local/cloud backends, active preset (`local-only`, `budget-hybrid`, `cloud-multi-model`, `research-multicloud`), and circuit-breaker health.

## 3. Dispatch a Self-Contained Contract

- Call **`fusion_delegate`** with a bounded, self-contained contract:
  - `task`: exact objective and output format (required).
  - `content`: optional primary code, diff, or text payload for the subtask.
  - `context`: only the minimal files, excerpts, or data required (never dump whole repositories or `.env*`/secrets).
  - `accept`: explicit acceptance criteria that define a usable result.
  - `constraints`: array of hard boundary strings (style, length, zero external deps, no invented APIs).
  - `refuse_if_uncertain: true`: instructs the delegated tier to refuse rather than fabricate when context is insufficient.
  - `escalate: true`: optional cheap-first ladder that starts on `$0.00` local or low-cost tiers and automatically escalates (capped at `max_escalations: 2`) if the small tier refuses or hits context/quality limits.
  - `confidentiality`: set `"local_only"` or `"confidential"` to enforce loopback-only execution via the Layer-1 Privacy Airlock.
  - For image tasks, set `modality: "image"` and pass `images` items with a workspace-bounded `path` or base64 `data` plus `mime_type`.
  - Example `fusion_delegate` arguments:
    ```json
    {
      "task": "Summarize the build failure and inspect the UI screenshot for layout regressions.",
      "content": "<build log excerpt>",
      "accept": "Return a JSON object with root_cause and visual_issues.",
      "constraints": ["Do not invent file paths", "Keep output under 200 words"],
      "modality": "image",
      "images": [{ "path": "docs/screenshot.png", "mime_type": "image/png" }],
      "confidentiality": "local_only",
      "refuse_if_uncertain": true,
      "escalate": true,
      "max_escalations": 2
    }
    ```
- For 2+ independent bounded subtasks, batch them into a single **`fusion_fanout`** call (`mode: "delegate"`) so cloud/multi-GPU hosts execute in parallel and single-GPU local hosts queue safely without OOM:
  ```json
  {
    "mode": "delegate",
    "confidentiality": "local_only",
    "items": [
      { "id": "log-1", "task": "Extract error codes as JSON.", "content": "<log A>" },
      { "id": "log-2", "task": "Extract error codes as JSON.", "content": "<log B>" }
    ]
  }
  ```

## 4. Verify Provenance Before Integrating

- Every response includes provenance metadata (`backend_used`, `tier`, `escalated`, `redactions_applied`, `verification_needed: true`).
- Treat delegated output strictly as a **draft claim**:
  1. Check `redactions_applied` to verify Layer 1 did not strip context essential to the task.
  2. Confirm referenced file paths, symbols, and APIs against the real workspace.
  3. Before accepting any generated code or edits, run the narrowest real test, lint, or typecheck command and observe actual output.

## 5. Single-GPU Vision Batching & Zero-Swap Phases (12 GB RTX 5070)

- **Two-phase ordering (zero unexpected swaps):** Finish all `tier: "fast"` (`gemma4-26b`) calls in Phase A before invoking **one** `tier: "deep"` (`qwen3.8-27b`, no vision) `fusion_critique` in Phase B.
- **Vision tool & batching:** `fusion_fanout` does not forward `images` arrays yet; call `fusion_delegate` directly with `modality: "image"`, `confidentiality: "local_only"`:
  - `4-up` warm batches for broad sweeps (~`23s` median / `~5.9s`/image).
  - `1-up` solo calls for dense charts, URL lists, or exact metric reads (~`11s`).
  - Treat `gemma4-26b` as an **extractor**, not the final judge: verify dense numbers and portfolio priority in the coordinator/verifier.
- **Avoid `gemma4-12b` for dense text/charts** (observed `ECONNRESET` on swap and garbled numbers). Never run Ollama concurrently with `llama-server`.
- **Workspace image staging:** `path_guard` checks `mustExist` before `withinApprovedRoot`. Probe with an existing non-text file (e.g. `assets/logo.svg` → `BINARY_FILE_REJECTED`) before staging large image sets inside the server's `cwd`; delete temp staging immediately after Phase A.
- **Private/client images:** Isolate solo with a redaction-only prompt and persist only a redacted stub before synthesis or critique.
