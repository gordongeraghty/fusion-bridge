---
name: clean-room-vericoding
description: Enforces Three-Surface Clean-Room Vericoding, frozen specification locks, blind two-call ClaimCheck back-translation, and anti-contagion critic isolation across Python, TypeScript, Node.js, and Rust tasks. Use whenever writing or reviewing critical logic, guardrails, parsers, SQLite or sync reducers, auth or billing rules, MCP routers, formal contracts, property tests, or multi-agent PR audits.
---
# Clean-Room Vericoding

Treat every coding agent as an untrusted producer validated by small, deterministic checkers and isolated clean-room critics. Proofs and passing test runs are cheap, whereas specification fidelity, contract non-vacuity, and preventing multi-agent reward-hacking contagion are the real bottlenecks.

## When to Use

- Implementing or refactoring high-blast-radius logic (auth, billing-tier airlocks, capability routers, SQLite or CRDT state reducers, parsers, compression, or statutory compliance gates)

- Writing or auditing formal contracts (PEP 316 `pre:`/`post:`, `icontract`, CrossHair, Z3, Dafny, Verus, Kani, Quint, or Lean 4) and property-based tests (`fast-check`, `Hypothesis`)

- Running stateless clean-room reviews (`egm-*` Goldfish critics or cross-LLM `fusion_critique` passes) where reward-hacking shortcuts or vacuous specs could slip past exit-code-zero checks

- Future-proofing brownfield modules via Functional Core / Imperative Shell extraction and JSON Reference Oracles

## Steps

### 1. Right-Size the Verification Rung (Do Not Boil the Ocean)

Match verification depth to churn rate and failure cost before writing specs:

- **Skip formal contracts on high-churn UI and CRUD:** Keep standard typechecks and component tests on fast-changing presentation layers where bugs are immediately visible and cheap to fix.

- **Rung 1-2 Default (`< 5s` pre-commit):** Enforce AST anti-vacuity (`ast-grep` with `stopBy: end`), property-based testing (`fast-check` or `Hypothesis`), diff-scoped mutation ratchets (`@mizchi/mutator --since HEAD`), and `N >= 6` noise-floor replay harnesses for performance diffs.

- **Rung 3-4 High-Value Cores (`< 10s` pre-commit / `< 60s` CI):** Extract a pure Functional Core (`<= 8` functions per file so helper dependency chains stay below depth 4). Verify bounded state and integer guards with Z3, CrossHair, Quint (`Quint Connect`), or Kani, and validate continuous math or production parity against a compact JSON Reference Oracle via Differential Random Testing (the AWS Cedar pattern).

- **Rung 5 Foundational Proofs (Async CI only):** Reserve Dafny, Verus (`--no-cheating`), or Lean 4 (`#print axioms` + `lake check --paranoid`) for stable, compact security or policy kernels.

### 2. Lock the Specification Before Implementation (`0444` Prefix & Hash Seal)

Never let the same agent turn edit both the specification and the implementation:

1. Draft or update the contract header, invariant predicate, or `spec_lock.json` in a dedicated spec step and surface any ambiguous edge cases as plain-English decision cards for human sign-off.

2. Seal the specification file (`chmod 0444` during test/mutation runs and record its SHA-256 hash against `git HEAD`).

3. Reject any implementation diff that modifies frozen contract headers, weakens tolerances, deletes tests, adds `.skip` or `xfail`, or widens fallback thresholds ("No Green Bought by Refusal").

### 3. Clear All Three Verification Surfaces Deterministically

Run `python3 scripts/verify_clean_room_gate.py` (bundled in this skill) alongside repo test runners so every change clears Surfaces A, B, and C:

- **Surface A (Verifier Acceptance, Zero Escape Hatches):** Static typecheckers, AST rules, and provers exit `0` with zero bypass tokens (`sorry`, `admit`, `native_decide`, `debug.skipKernelTC`, `assume(false)`, `{:verify false}`, `{:axiom}`, `expect` in Dafny, `#[verifier::external_body]`, `@ts-ignore`, empty `catch {}`, or `pragma: no mutate` density above `10%`).

- **Surface B (Syntactic Output Binding, `< 10ms` AST Walk):** Every contracted public function must bind its return value (`__return__`, `result`) or mutated state (`self.<attr>`) in at least one postcondition. Reject `post: True`, reflexive `post: x == x`, input-only postconditions, and antecedent-failure `pre: False`.

- **Surface C (Semantic Discrimination & Mutation Survival):** Plant or run at least one consequential code mutant per postcondition clause (`@mizchi/mutator --since HEAD --fail-on-survived`, `cosmic-ray` on Windows Python, `mutmut` on Linux/WSL, or `pdd-prove`). Probe trivial witnesses (empty list `[]`, `0`, constant error return): if a constant or refusal stub passes the contract, treat the postcondition as vacuous (typically a one-way `==>` where bi-implication `<==>` is required).

### 4. Execute Two-Call Blind `ClaimCheck` & Contagion-Free Critique

Reward-hacking shortcuts propagate across agents when critics read author plans, justifying comments, `<think>` traces, or `"ALL TESTS PASSED"` banners. Enforce strict two-call information hiding across separate model families (for example via Fusion Bridge):

1. **Sanitize the payload:** Strip all `<think>...</think>` blocks, author plans, conversational rationales, model-identity headers, and test-pass banners. Re-read the frozen spec directly from disk and verify its SHA-256 hash.

2. **Call 1 - Blind Informalizer (Fast Cross-Model Worker):** Pass *only* the formal contract or assertion diff (withhold the original human requirement). Ask the model to state in plain English exactly what inputs are accepted, what outputs are guaranteed, and what edge cases are permitted.

3. **Call 2 - Blind Semantic Judge (Stateless Goldfish Critic):** Pass *only* the original human requirement and Call 1's plain-English back-translation (withhold the formal code/proof artifact to avoid syntactic anchoring). Flag `disputed` whenever the back-translation allows trivial refusal, empty outputs, or weaker bounds than requested.

4. **Emit a 4-Slot Proof Receipt:** Record `surface_a_acceptance`, `surface_b_binding`, `surface_c_mutation_discrimination`, and `human_fidelity_signoff` (`PENDING_HUMAN` until a named human approves intent changes) bound to `git_head` and `spec_sha256`.

### 5. Serialize Heavy Verifiers Around Local GPU/RAM Inference

On single-GPU workstations (such as 12 GB VRAM + 32 GB RAM running `llama-server` with MoE or 30B dense weights), never spawn unconstrained Vitest, pytest, Z3, or mutation worker forks concurrently with active local token generation. Finish patch generation first, then run verification workers with bounded concurrency (`-j 2` or `--maxWorkers=2`).

## Gotchas

- **Compiler exit 0 is not proof:** Lean `lake build` exits `0` on `sorry` warnings, Dafny `dafny audit` misses `expect` statements (assumed true at proof time, halting at runtime), and CrossHair hides `UNKNOWN` path timeouts unless `--report_all` is checked. Always run explicit audit gates (`#print axioms`, `verus --no-cheating`, `verify_clean_room_gate.py`).

- **One-way implication trap:** Writing `status == 200 ==> valid_token` is 100% satisfied by a handler that returns `403` for everyone. Require bi-implication (`iff`) or explicit liveness/positive-witness tests so safety cannot be bought by refusal.

- **Windows 11 Python mutation tooling:** `mutmut` relies on POSIX `fork` and requires WSL or Linux CI; on native Windows 11 shells, use `verify_clean_room_gate.py` AST checks + `Hypothesis` + `CrossHair` locally and run `mutmut` in WSL/CI (or `cosmic-ray` natively).

- **Floating-point SMT tail timeouts:** Avoid raw IEEE-754 `QF_FP` Z3 proofs in synchronous pre-commit hooks due to bit-blasting tail latency; isolate integer/state guards for Z3 and verify floating-point kernels against Reference Oracles + property fuzzing.

See `references/three-surface-and-claimcheck-protocol.md` for JSON Proof Receipt schemas, cross-LLM prompt templates, and `ast-grep` rules.
