# Three-Surface Verification & Two-Call Blind ClaimCheck Reference

## 1. Two-Call Blind ClaimCheck Prompt Templates (arXiv:2610.17358)

Never combine informalization and semantic judging into a single prompt, and never leak the author's plan, `<think>` trace, or `"ALL TESTS PASSED"` status banner into either call.

### Call 1: Blind Informalizer (Receives ONLY the Formal Contract / Assertions)

```text
System: You are a blind specification translator. You receive ONLY a formal contract, type signature, or assertion block. You have NO access to the original user requirement.
Task: State in concise, literal plain English:
1. Accepted Inputs: Which inputs satisfy the preconditions (and which inputs are refused or out of scope)?
2. Guaranteed Outputs: What exact relationship between inputs, return values, and mutated state is enforced?
3. Permitted Degenerate Behaviours: Would returning an empty list, zero, a constant error/refusal, or leaving state unchanged satisfy these rules?
Discard purely syntactic noise (double negations, trivial true conjunctions). Do not guess what the author intended; describe only what the written rules strictly force.
```

### Call 2: Blind Semantic Judge (Receives ONLY Human Requirement + Call 1 English Output)

```text
System: You are a clean-room specification fidelity judge. Compare the Original Requirement against the Blind Back-Translation of what the specification actually enforces. You intentionally do not see the raw code or proof syntax.
Classify the match as CONFIRMED or DISPUTED.
Dispute immediately if any of these defects appear:
- POSTCONDITION_TOO_WEAK: Degenerate outputs (0, empty list, partial match) satisfy the back-translation.
- GREEN_BOUGHT_BY_REFUSAL: One-way implication allows rejecting valid inputs (e.g. returning 403/error for valid callers) instead of bi-implication (if and only if).
- OVER_CONSTRAINED_INPUT: Valid boundary or rounding cases required by the user are rejected.
- UNBOUND_OUTPUT: Side effects or return fields mentioned in the requirement are left unconstrained.
Return strict JSON: {"verdict": "CONFIRMED" | "DISPUTED", "defect_class": "NONE" | "...", "discrepancy": "..."}
```

## 2. TypeScript / JavaScript Anti-Vacuity `ast-grep` Rules (`@ast-grep/cli`)

Always include `stopBy: end` inside relational `has` blocks so traversal reaches nested statements:

```yaml
id: ts/no-assertion-free-test
language: TypeScript
severity: error
message: "Surface B failure: test block contains no concrete expect(), assert(), or fc.assert() call."
files: ["**/*.test.ts", "**/*.spec.ts", "**/*.test.tsx", "**/*.test.mjs"]
rule:
  kind: call_expression
  all:
    - has:
        field: function
        regex: "^(it|test)$"
    - not:
        has:
          stopBy: end
          any:
            - pattern: expect($$$)
            - pattern: assert($$$)
            - pattern: assert.strictEqual($$$)
            - pattern: assert.deepStrictEqual($$$)
            - pattern: fc.assert($$$)
---
id: ts/no-tobedefined-only-test
language: TypeScript
severity: error
message: "Surface C weakness: test only checks .toBeDefined()/.toBeTruthy() without value assertions."
files: ["**/*.test.ts", "**/*.spec.ts"]
rule:
  kind: call_expression
  all:
    - has:
        field: function
        regex: "^(it|test)$"
    - has:
        stopBy: end
        any:
          - pattern: expect($$$).toBeDefined()
          - pattern: expect($$$).toBeTruthy()
    - not:
        has:
          stopBy: end
          any:
            - pattern: expect($$$).toBe($$$)
            - pattern: expect($$$).toEqual($$$)
            - pattern: expect($$$).toStrictEqual($$$)
            - pattern: expect($$$).toThrow($$$)
            - pattern: fc.assert($$$)
```

## 3.Toolchain Audit Commands (Read-Only CI Outside Agent Write Path)

| Toolchain | Mandatory Read-Only CI Audit Command | Extra Loophole Check |
| :--- | :--- | :--- |
| **Lean 4** | `#print axioms <target>` allowlisting only `Classical.choice`, `propext`, `Quot.sound` + `lake check --paranoid` | AST-ban `debug.skipKernelTC`, `sorry`, `admit`, `native_decide` |
| **Dafny** | `dafny audit --report-file:audit.md` | Explicitly ban `expect` (missed by `dafny audit`) and `decreases *` |
| **Verus (Rust)** | `cargo verus verify --locked -- --no-cheating` | Diff-ban `#[verifier::external_body]`, `axiom fn`, `assume(` |
| **Kani (Rust)** | `cargo kani` with unwinding assertions left enabled | Diff-ban `kani::assume` tightening and unverified `#[kani::stub]` |
| **TypeScript / Node** | `tsc --noEmit` + `ast-grep scan` + `npx @mizchi/mutator --since HEAD --fail-on-survived` | Block `.skip`, `.only`, deleted tests, or widened fallback thresholds |
| **Python** | `python3 -I verify_clean_room_gate.py` + `pytest` (`Hypothesis`) + `crosshair check --report_all` | Treat CrossHair `UNKNOWN` / `INCONCLUSIVE` as non-proof; run `mutmut` in Linux/WSL CI |
