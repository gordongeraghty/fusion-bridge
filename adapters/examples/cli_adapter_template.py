#!/usr/bin/env python3
"""
Fusion Bridge v2.0 — CLI JSON Compute Adapter Template (Python 3, zero deps).

Contract:
  - Reads a single JSON object from stdin:
      {
        "schema_version": 1,
        "request_id": "...",
        "operation": "probe" | "route" | "dispatch",
        "confidentiality_tier": "internal",
        "timeout_ms": 30000,
        "payload": {...}
      }
    (Also accepts legacy "action" as a fallback for "operation".)
  - Writes a single JSON object to stdout:
      {
        "schema_version": 1,
        "ok": true | false,
        "status": "ok" | "error",
        "result": {...} | null,
        "error": "..." | null,
        "metadata": {...}
      }
  - Sends any diagnostics strictly to stderr (never pollute stdout).

Copy this file, replace the TODO sections with your backend calls (Modal,
RunPod, Colab, Kaggle, Slurm, local GPU worker, or custom media pipeline),
and register it under `adapters` in `~/.config/fusion-bridge/config.json`.
"""

from __future__ import annotations

import json
import os
import platform
import sys
import time
import uuid
from typing import Any

ADAPTER_NAME = os.environ.get("FUSION_ADAPTER_NAME", "example-cli-adapter")
DEFAULT_COST_TIER = "free"  # "free" | "low" | "frontier"
SUPPORTED_MODALITIES = ["compute"]


def log_err(message: str) -> None:
    """Write diagnostic messages strictly to stderr."""
    sys.stderr.write(f"[{ADAPTER_NAME}] {message}\n")


def handle_probe(payload: dict[str, Any]) -> dict[str, Any]:
    """Check whether this compute backend is reachable and ready."""
    _ = payload  # Optional probe hints from fusion-bridge

    # TODO: Check credentials presence (without logging values), CLI binary
    # availability, or cluster queue status.
    return {
        "adapter": ADAPTER_NAME,
        "available": True,
        "locality": "adapter",
        "tier": "compute",
        "cost_tier": DEFAULT_COST_TIER,
        "modalities": SUPPORTED_MODALITIES,
        "capabilities": {
            "async_jobs": True,
            "dry_run": True,
        },
        "host": {
            "os": platform.system().lower(),
            "arch": platform.machine(),
        },
        "health": "ok",
    }


def handle_route(payload: dict[str, Any]) -> dict[str, Any]:
    """Evaluate suitability and estimate cost/latency without running the job."""
    max_cost_usd = float(payload.get("max_cost_usd", 0.0))
    modality = str(payload.get("modality", "compute"))

    if modality not in SUPPORTED_MODALITIES:
        return {
            "eligible": False,
            "score": 0.0,
            "estimated_cost_usd": 0.0,
            "estimated_latency_s": 0,
            "target": None,
            "reason": f"Unsupported modality: {modality}",
        }

    # TODO: Estimate real cost and queue latency for your backend.
    estimated_cost_usd = 0.0
    if estimated_cost_usd > max_cost_usd:
        return {
            "eligible": False,
            "score": 0.0,
            "estimated_cost_usd": estimated_cost_usd,
            "estimated_latency_s": 0,
            "target": None,
            "reason": f"Estimated cost ${estimated_cost_usd:.4f} exceeds max_cost_usd ${max_cost_usd:.4f}",
        }

    return {
        "eligible": True,
        "score": 0.85,
        "estimated_cost_usd": estimated_cost_usd,
        "estimated_latency_s": 10,
        "target": f"{ADAPTER_NAME}:default",
        "reason": "Template adapter ready within budget cap",
    }


def handle_dispatch(payload: dict[str, Any]) -> dict[str, Any]:
    """Execute or submit a compute job, honoring dry_run and max_cost_usd."""
    started = time.monotonic()
    task = str(payload.get("task", "")).strip()
    dry_run = bool(payload.get("dry_run", False))
    max_cost_usd = float(payload.get("max_cost_usd", 0.0))

    if not task:
        return {
            "status": "rejected",
            "job_id": None,
            "dry_run": dry_run,
            "output": None,
            "error": "Missing required payload.task",
            "usage": {"estimated_cost_usd": 0.0, "duration_ms": 0},
            "provenance": {"adapter": ADAPTER_NAME, "verification_needed": True},
        }

    # TODO: Replace with actual cost check before launching paid compute.
    estimated_cost_usd = 0.0
    if estimated_cost_usd > max_cost_usd:
        return {
            "status": "rejected",
            "job_id": None,
            "dry_run": dry_run,
            "output": None,
            "error": f"Estimated cost ${estimated_cost_usd:.4f} exceeds max_cost_usd ${max_cost_usd:.4f}",
            "usage": {"estimated_cost_usd": estimated_cost_usd, "duration_ms": 0},
            "provenance": {"adapter": ADAPTER_NAME, "verification_needed": True},
        }

    job_id = f"job-{uuid.uuid4().hex[:12]}"

    if dry_run:
        elapsed_ms = int((time.monotonic() - started) * 1000)
        return {
            "status": "completed",
            "job_id": job_id,
            "dry_run": True,
            "output": f"[dry-run] Validated task for {ADAPTER_NAME}: {task[:160]}",
            "usage": {"estimated_cost_usd": 0.0, "duration_ms": elapsed_ms},
            "provenance": {"adapter": ADAPTER_NAME, "verification_needed": True},
        }

    # TODO: Submit or execute your real job here (e.g., Slurm sbatch, Modal run,
    # RunPod API call, Kaggle kernel push, or local worker invocation).
    elapsed_ms = int((time.monotonic() - started) * 1000)
    return {
        "status": "completed",
        "job_id": job_id,
        "dry_run": False,
        "output": f"[template] Replace handle_dispatch() in cli_adapter_template.py to execute: {task[:160]}",
        "usage": {"estimated_cost_usd": estimated_cost_usd, "duration_ms": elapsed_ms},
        "provenance": {"adapter": ADAPTER_NAME, "verification_needed": True},
    }


def emit_response(
    *,
    ok: bool,
    status: str,
    result: Any = None,
    error: str | None = None,
    operation: Any = None,
    request_id: Any = None,
) -> None:
    """Write a schema_version 1 adapter response envelope to stdout."""
    metadata: dict[str, Any] = {"adapter": ADAPTER_NAME}
    if operation is not None:
        metadata["operation"] = operation
    if request_id is not None:
        metadata["request_id"] = request_id
    sys.stdout.write(
        json.dumps(
            {
                "schema_version": 1,
                "ok": ok,
                "status": status,
                "result": result,
                "error": error,
                "metadata": metadata,
            }
        )
        + "\n"
    )


def main() -> int:
    raw = sys.stdin.read().strip()
    if not raw:
        emit_response(
            ok=False,
            status="error",
            result=None,
            error="Empty stdin; expected JSON request",
        )
        return 1

    try:
        request = json.loads(raw)
        if not isinstance(request, dict):
            raise ValueError("Top-level JSON must be an object")
    except Exception as exc:
        log_err(f"Invalid JSON input: {exc}")
        emit_response(
            ok=False,
            status="error",
            result=None,
            error=f"Invalid JSON input: {exc}",
        )
        return 1

    operation = request.get("operation") or request.get("action")
    request_id = request.get("request_id")
    payload = request.get("payload")
    if payload is None:
        payload = {}
    if not isinstance(payload, dict):
        emit_response(
            ok=False,
            status="error",
            result=None,
            error="payload must be a JSON object",
            operation=operation,
            request_id=request_id,
        )
        return 1

    handlers = {
        "probe": handle_probe,
        "route": handle_route,
        "dispatch": handle_dispatch,
    }
    handler = handlers.get(operation)
    if handler is None:
        emit_response(
            ok=False,
            status="error",
            result=None,
            error=f"Unknown operation: {operation!r}. Expected one of: probe, route, dispatch",
            operation=operation,
            request_id=request_id,
        )
        return 1

    try:
        result = handler(payload)
        emit_response(
            ok=True,
            status="ok",
            result=result,
            error=None,
            operation=operation,
            request_id=request_id,
        )
        return 0
    except Exception as exc:
        log_err(f"Handler error for {operation}: {exc}")
        emit_response(
            ok=False,
            status="error",
            result=None,
            error=f"Adapter execution error: {exc}",
            operation=operation,
            request_id=request_id,
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
