---
name: cross-critique
description: >-
  Runs an explicit, user-invoked cross-model adversarial critique using the
  fusion-bridge MCP server (fusion_critique / fusion_fanout) with built-in
  refutation lenses and structured JSON arbitration. Use when the user invokes
  /cross-critique or explicitly requests an independent cross-family review of
  code diffs, patches, architecture plans, or specs.
---
# Cross-Model Critique (`/cross-critique`)

Use `fusion_critique` (and `fusion_fanout` for parallel multi-lens reviews) as an independent, stateless external sensor—never as an automatic background trigger and never as a substitute for running real tests.

## 1. Assemble a Grounded Verification Packet

- State a crisp **`INTENT:`** line explaining what changed, what tests/specs expect, and which invariants must hold.
- Inspect workspace state with portable git commands (`git status --porcelain`).
- If `HEAD` exists, collect tracked diffs while excluding lockfiles (`git diff HEAD -- . ':(exclude)*lock*' ':(exclude)*.lock'`). For an unborn `HEAD` or untracked hand-authored files, include only the relevant new source and test files.
- Never include `.env*`, `*.pem`, `*.key`, credentials, or private tokens. (Layer 1 also runs deterministic secret redaction and enforces the Privacy Airlock automatically.)
- Attach relevant test diffs and the verbatim output of the narrowest test, typecheck, or lint command you ran.

## 2. Run `fusion_critique` (or `fusion_fanout` for Multi-Lens Review)

- Call **`fusion_critique`** with:
  - `content`: the compact verification packet (smart context packing prioritizes source and security hunks over generated files).
  - `context`: key repository invariants, architectural rules, or acceptance criteria.
  - `lenses`: array of one or more built-in adversarial refutation lenses (e.g., `["correctness", "security"]`):
    - `correctness` — logic bugs, edge cases, race conditions, broken contracts
    - `security` — injection, auth/permission flaws, SSRF, secret leakage, path traversal
    - `hallucination` — fabricated APIs, mismatched signatures, unverified file/line claims
    - `scope_drift` — unintended edits, regressions outside the task boundary, missing requirements
  - `confidentiality`: set `"local_only"` or `"confidential"` whenever the payload must stay strictly on loopback (`127.0.0.1` / `localhost` / `::1`).
  - Example `fusion_critique` arguments:
    ```json
    {
      "content": "INTENT: harden path guard\n<redacted diff and test output>",
      "context": "Must reject non-image files and directory traversal.",
      "lenses": ["correctness", "security"],
      "confidentiality": "local_only"
    }
    ```
- For high-risk changes, call **`fusion_fanout`** with `mode: "critique"` and `items` entries (`{ "id", "content", "lens" }`) to run multiple refutation lenses in one MCP round-trip (run in parallel when `privacy_mode` is `"cloud"` or the host has several GPUs, and one at a time in all other cases):
  ```json
  {
    "mode": "critique",
    "context": "Key repository invariants and acceptance criteria.",
    "confidentiality": "local_only",
    "items": [
      { "id": "cor", "content": "<redacted diff>", "lens": "correctness" },
      { "id": "sec", "content": "<redacted diff>", "lens": "security" }
    ]
  }
  ```

## 3. Apply Built-In Structured Arbitration & Verify Empirically

- `fusion_critique` enforces a structured JSON verdict (**`VERIFIED`**, **`VERIFIED_WITH_CAVEATS`**, or **`REFUTED`**) with evidence/citations per finding, built-in cross-finding arbitration, and a provenance envelope (`backend_used`, `tier`, `escalated`, `redactions_applied`, `verification_needed: true`).
- Treat every returned finding strictly as an **unverified claim**, never as ground truth:
  1. Open the cited files and line ranges in the workspace to confirm whether each finding actually holds.
  2. Dismiss findings whose citations contradict the live code; note why in one sentence.
  3. For each confirmed finding (prioritizing `P0` and `P1` items), apply a surgical fix and re-run the narrowest real test/typecheck/build command.
- Never report `VERIFIED` or `PASS` without observed command output from real workspace verification.
