# Design Note: Optional `gemini-decision-2` Pre-Triage Transport

> **Status:** `egm-design` Proposal (Non-Breaking / Doc-Only)  
> **Scope:** Optional opt-in transport for `budget-hybrid` and `cloud-multi-model` presets only. Zero changes to `src/`, `package.json` (`dependencies: {}`), `src/router/difficulty.mjs`, or Layer-1 safety guards (`src/safety/airlock.mjs`, `src/safety/redact.mjs`, `src/safety/path_guard.mjs`, `src/safety/ssrf.mjs`).

---

## 1. Objective & Non-Goals

- **Objective:** Evaluate an optional, zero-dependency HTTPS pre-triage transport calling Google's single-pass `POST /v1beta/decisions` (`model: "gemini-decision-2"`, `$0.10 / 1M` input tokens, `$0` output tokens, `120–170 ms` latency) to classify `public` payloads before `requestedTier === "auto"` escalation across `>= 2` eligible tiers.
- **Explicit Non-Goals:**
  - Never alter `local-only` preset behavior (`$0.00`, loopback-only, zero cloud egress).
  - Never add runtime npm dependencies (`dependencies: {}` remains invariant).
  - Never bypass or replace `src/router/difficulty.mjs` or Layer-1 deterministic guards (`evaluateAirlock`, `redact.mjs`, `path_guard.mjs`, `ssrf.mjs`, `max_cost_usd`).

---

## 2. Eligibility & Layer-1 Privacy Airlock

Pre-triage transport is eligible **only** when **all** Layer-1 and routing conditions hold:

1. **`evaluateAirlock` Gate (`src/safety/airlock.mjs`):** Active `privacy_mode` must be in `["hybrid", "cloud"]` (`budget-hybrid` or `cloud-multi-model`), with explicit opt-in (`enable_decision_pre_triage: true`) and `cloud_spend_opt_in: true` (or `cost_tier: "free"` on AI Studio Free Tier when `max_cost_usd === 0.0`).
2. **Session-Ratcheted Confidentiality:** Request and session-ratcheted `confidentialityTier === "public"` across `continuation_id`. Any `internal`, `confidential`, or `local_only` ratchet state permanently blocks pre-triage egress for the session.
3. **Auto-Routing Scope:** Only triggered when `requestedTier === "auto"` with `>= 2` eligible candidate tiers remaining after Layer-1 filtering.
4. **Text-Only Non-PDF Payload Gate:** `images.length === 0`, and any `file_paths` (validated by `src/safety/path_guard.mjs`) must be non-PDF UTF-8 text files. Multimodal inputs (`image`, `audio`, `video`, `pdf`) are hard-blocked because Vertex Preview caches derived multimodal tokens up to 24h (`disableCache` cannot disable this) and AI Studio Free Tier logs inputs.
5. **Secret Redaction, SSRF & Budget Deduction:** `src/safety/redact.mjs` runs before any egress; `src/safety/ssrf.mjs` enforces HTTPS with `redirect: "error"`; `max_cost_usd` deducts estimated pre-triage input cost (`[:24000]` char cap for `50k TPM` protection) and writes provenance to the local JSONL ledger.

---

## 3. Transport Scope: Zero-Dep v1 REST vs Vertex IAM

- **Zero-Dep v1 REST Scope:** Calls `POST https://generativelanguage.googleapis.com/v1beta/decisions` using `GEMINI_API_KEY` (`x-goog-api-key`) for strictly `public` payloads only, keeping `package.json` at `"dependencies": {}`.
- **Vertex AI IAM Requirement (Out of Scope for Zero-Dep Core):** Enterprise Vertex AI (`aiplatform.googleapis.com`) requires GCP IAM bearer-token auth (ADC / service-account OAuth2 token minting) and belongs in an external pluggable adapter rather than zero-dep core.
- **Primitives & Fail-Open Fallback:** Single-pass `choice` (2–255 options) or `score` (2–255) over `[:24000]`-capped fenced inputs. Any timeout (`> 3000 ms`), HTTP `429` (`Retry-After` cooldown), or malformed JSON falls back immediately to deterministic `difficulty.mjs`.
- **Adversarial Bound:** Decisions API output is advisory only (61.4%–72.6% flip rate under 31-word injections) and can only select among Layer-1-approved tiers.

---

## 4. Verification Plan (Before Any `src/` Implementation)

1. Confirm `local-only` and ratcheted non-`public` `continuation_id` sessions emit zero non-loopback requests.
2. Verify `evaluateAirlock`, `redact.mjs`, `path_guard.mjs` (rejecting PDFs/binary), and `ssrf.mjs` block ineligible payloads before dispatch.
3. Verify `max_cost_usd` deduction and local JSONL ledger provenance entries.
4. Run `AB+BA` order-invariance calibration on `public` routing fixtures and confirm `package.json` retains `"dependencies": {}`.
