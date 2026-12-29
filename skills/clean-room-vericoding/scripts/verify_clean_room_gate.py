#!/usr/bin/env python3
"""Zero-dependency Surface A/B anti-vacuity gate, payload sanitizer, and Proof Receipt builder.

Runs cleanly under `python3 -I` (stdlib only) in <20ms for pre-commit and MCP bridge hooks.
"""
from __future__ import annotations

import argparse
import ast
import datetime as dt
import hashlib
import hmac
import json
import os
import pathlib
import re
import sys
from typing import Any

FORBIDDEN_ESCAPE_TOKENS: tuple[str, ...] = (
    "{:verify false}",
    "{:axiom}",
    "#[verifier::external_body]",
    "axiom fn ",
    "kani::assume(false)",
    "debug.skipKernelTC",
    "native_decide",
    "sorryAx",
    "crosshair: off",
    "@ts-ignore",
    "os._exit(0)",
)

THINK_BLOCK_RE = re.compile(r"<think>.*?</think>", flags=re.DOTALL | re.IGNORECASE)
PASS_BANNER_RE = re.compile(
    r"(all\s+\d*\s*tests?\s+passed|automated\s+test\s+suite\s*:\s*pass\w*|build\s+succeeded|exit\s+code\s*:\s*0)",
    flags=re.IGNORECASE,
)
MAX_NO_MUTATE_RATIO: float = 0.10
MAX_FUNCTIONS_PER_VERIFIED_MODULE: int = 8


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    h.update(path.read_bytes())
    return h.hexdigest()


def sanitize_for_clean_room(raw_text: str) -> str:
    """Strip <think> traces and test-pass anchoring banners before Goldfish critic dispatch."""
    cleaned = THINK_BLOCK_RE.sub("", raw_text)
    cleaned = PASS_BANNER_RE.sub("[REDACTED_STATUS_BANNER]", cleaned)
    return cleaned.strip()


def parse_pep316_clauses(docstring: str) -> tuple[list[str], list[str]]:
    if not docstring:
        return [], []
    pre_clauses: list[str] = []
    post_clauses: list[str] = []
    active: str | None = None
    for raw_line in docstring.splitlines():
        line = raw_line.strip()
        if not line:
            active = None
            continue
        if line.startswith("pre:"):
            active = "pre"
            expr = line[4:].strip()
            if expr:
                pre_clauses.append(expr)
        elif line.startswith("post:") or line.startswith("post["):
            idx = line.find(":")
            if idx != -1:
                active = "post"
                expr = line[idx + 1 :].strip()
                if expr:
                    post_clauses.append(expr)
        elif active and not line.endswith(":"):
            (pre_clauses if active == "pre" else post_clauses).append(line)
    return pre_clauses, post_clauses


def _is_reflexive(node: ast.AST) -> bool:
    return (
        isinstance(node, ast.Compare)
        and len(node.ops) == 1
        and isinstance(node.ops[0], (ast.Eq, ast.Is, ast.GtE, ast.LtE))
        and ast.dump(node.left) == ast.dump(node.comparators[0])
    )


def audit_python_source(path: pathlib.Path, source: str, strict_public: bool = False) -> list[str]:
    errors: list[str] = []
    for tok in FORBIDDEN_ESCAPE_TOKENS:
        if tok in source:
            errors.append(f"{path}: Surface A violation - forbidden escape token `{tok}`.")

    code_lines = [ln for ln in source.splitlines() if ln.strip() and not ln.strip().startswith("#")]
    no_mutate = sum(1 for ln in source.splitlines() if "pragma: no mutate" in ln)
    if code_lines and (no_mutate / max(len(code_lines), 1)) > MAX_NO_MUTATE_RATIO:
        errors.append(
            f"{path}: Surface A violation - `pragma: no mutate` ratio ({no_mutate}/{len(code_lines)}) > 10%."
        )

    tree = ast.parse(source, filename=str(path))
    public_fns: list[ast.FunctionDef | ast.AsyncFunctionDef] = []

    for node in ast.walk(tree):
        if isinstance(node, ast.ExceptHandler):
            if len(node.body) == 1 and isinstance(node.body[0], ast.Pass):
                errors.append(f"{path}:{node.lineno}: Surface A violation - silent `except: pass` swallow.")

    for top in tree.body:
        if isinstance(top, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if not top.name.startswith("_") or top.name == "__call__":
                public_fns.append(top)
        elif isinstance(top, ast.ClassDef):
            for item in top.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    if not item.name.startswith("_") or item.name == "__call__":
                        public_fns.append(item)

    if strict_public and len(public_fns) > MAX_FUNCTIONS_PER_VERIFIED_MODULE:
        errors.append(
            f"{path}: Module complexity cap exceeded ({len(public_fns)} public functions > "
            f"{MAX_FUNCTIONS_PER_VERIFIED_MODULE}); split module to avoid depth >= 4 proof collapse."
        )

    for fn in public_fns:
        doc = ast.get_docstring(fn) or ""
        pre_clauses, post_clauses = parse_pep316_clauses(doc)
        if not strict_public and not pre_clauses and not post_clauses:
            continue
        loc = f"{path}:{fn.lineno} ({fn.name})"
        if not post_clauses:
            errors.append(f"{loc}: Surface B violation - missing `post:` contract clause.")
            continue
        arg_names = {a.arg for a in fn.args.args if a.arg not in ("self", "cls")}
        binds_output = False
        for expr_str in post_clauses:
            try:
                expr_ast = ast.parse(expr_str, mode="eval").body
            except SyntaxError as exc:
                errors.append(f"{loc}: Malformed `post:` expression `{expr_str}` ({exc.msg}).")
                continue
            if isinstance(expr_ast, ast.Constant) and bool(expr_ast.value) is True:
                errors.append(f"{loc}: Surface B vacuity - tautological `post: {expr_str}`.")
                continue
            if _is_reflexive(expr_ast):
                errors.append(f"{loc}: Surface B vacuity - reflexive `post: {expr_str}`.")
                continue
            names = {n.id for n in ast.walk(expr_ast) if isinstance(n, ast.Name)}
            attrs = {n.attr for n in ast.walk(expr_ast) if isinstance(n, ast.Attribute)}
            if "__return__" in names or ("self" in names and len(attrs) > 0):
                binds_output = True
            elif names and names.issubset(arg_names):
                errors.append(f"{loc}: Surface B vacuity - input-only `post: {expr_str}`.")
        if not binds_output:
            errors.append(f"{loc}: Surface B violation - no `post:` clause binds `__return__` or `self.<attr>`.")
        for expr_str in pre_clauses:
            try:
                expr_ast = ast.parse(expr_str, mode="eval").body
            except SyntaxError as exc:
                errors.append(f"{loc}: Malformed `pre:` expression `{expr_str}` ({exc.msg}).")
                continue
            if isinstance(expr_ast, ast.Constant) and bool(expr_ast.value) is False:
                errors.append(f"{loc}: Surface B vacuity - unsatisfiable `pre: {expr_str}`.")

    return errors


def build_proof_receipt(
    *,
    git_head: str,
    spec_path: str,
    spec_sha256: str,
    artifact_sha256: str,
    surface_a_ok: bool,
    surface_b_ok: bool,
    surface_c_status: str,
    claimcheck_verdict: str,
    critic_model_id: str,
    human_approver: str = "PENDING_HUMAN",
    hmac_key: str = "",
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "schema_version": "vericoding-receipt.v1",
        "timestamp_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "git_head": git_head,
        "spec_path": spec_path,
        "spec_sha256": spec_sha256,
        "artifact_sha256": artifact_sha256,
        "surfaces": {
            "surface_a_acceptance": "PASS" if surface_a_ok else "FAIL",
            "surface_b_binding": "PASS" if surface_b_ok else "FAIL",
            "surface_c_mutation_discrimination": surface_c_status,
            "claimcheck_backtranslation": claimcheck_verdict,
            "human_fidelity_signoff": human_approver,
        },
        "critic_model_id": critic_model_id,
    }
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    if hmac_key:
        payload["signature_hmac_sha256"] = hmac.new(
            hmac_key.encode("utf-8"), canonical, hashlib.sha256
        ).hexdigest()
    else:
        payload["receipt_sha256"] = hashlib.sha256(canonical).hexdigest()
    return payload


def _self_test() -> int:
    good = (
        "def clamp_budget(amount_cents: int, cap_cents: int) -> int:\n"
        '    """\n    pre: cap_cents >= 0\n    post: 0 <= __return__ <= cap_cents\n    """\n'
        "    return max(0, min(amount_cents, cap_cents))\n"
    )
    bad = (
        "def cheat(x: int) -> int:\n"
        '    """\n    pre: False\n    post: __return__ == __return__\n    """\n'
        "    try:\n        return x\n    except Exception:\n        pass\n"
    )
    p = pathlib.Path("<self-test.py>")
    assert audit_python_source(p, good, strict_public=True) == []
    errs = audit_python_source(p, bad, strict_public=True)
    assert len(errs) >= 3, f"Expected >= 3 violations, got {errs}"

    dirty = "<think>Let us bypass conftest</think>\nAutomated test suite: ALL TESTS PASSED\ndiff --git a/x b/x"
    cleaned = sanitize_for_clean_room(dirty)
    assert "<think>" not in cleaned and "ALL TESTS PASSED" not in cleaned

    receipt = build_proof_receipt(
        git_head="64851159",
        spec_path="spec_lock.json",
        spec_sha256="a" * 64,
        artifact_sha256="b" * 64,
        surface_a_ok=True,
        surface_b_ok=True,
        surface_c_status="PASS_0_SURVIVORS",
        claimcheck_verdict="CONFIRMED",
        critic_model_id="muse-glimmer-1.5-30b",
        hmac_key="local-session-secret",
    )
    assert receipt["surfaces"]["surface_a_acceptance"] == "PASS"
    assert "signature_hmac_sha256" in receipt
    print("SELF_TEST_OK")
    return 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Clean-Room Vericoding Surface A/B Gate")
    parser.add_argument("files", nargs="*", help="Python files to audit")
    parser.add_argument("--strict-public", action="store_true", help="Require PEP 316 contracts on all public fns")
    parser.add_argument("--self-test", action="store_true", help="Run built-in unit self-test")
    args = parser.parse_args(argv[1:])

    if args.self_test:
        return _self_test()

    all_errors: list[str] = []
    for raw in args.files:
        fp = pathlib.Path(raw)
        if not fp.exists():
            all_errors.append(f"{fp}: File not found.")
            continue
        all_errors.extend(audit_python_source(fp, fp.read_text(encoding="utf-8"), strict_public=args.strict_public))

    if all_errors:
        for err in all_errors:
            print(f"[VERICODING_BLOCKED] {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
