---
title: Compute Adapters (fusion_dispatch)
description: Plug in Colab, Kaggle, Modal, RunPod, Slurm, or custom local pipelines via CLI JSON or HTTP JSON adapters.
---

:::note[Why is fusion_dispatch hidden by default?]
`fusion_dispatch` stays hidden from `tools/list` until at least one enabled CLI or HTTP adapter exists in `~/.config/fusion-bridge/config.json`. That keeps host tool-list token overhead small. Calls also need `allow_adapters: true` and `privacy_mode: "hybrid"` or `"cloud"`. The `research-multicloud` preset sets both. An adapter with `locality: "local"` can also run in `local-only` mode.
:::

## Starter templates

- **CLI JSON (`stdin` -> `stdout`):** `adapters/examples/cli_adapter_template.py` (Python 3 stdlib, zero deps).
- **HTTP JSON (`POST /`, `/probe`, `/route`, `/dispatch`):** `adapters/examples/http_adapter_template.mjs` (Node.js 18+ ESM, zero deps).

## Three-operation contract (`schema_version: 1`)

Every adapter implements:

1. **`probe`:** Return availability, supported `modalities`, `locality: "adapter"`, and `cost_tier`.
2. **`route`:** Estimate cost and latency without launching a job.
3. **`dispatch`:** Execute or enqueue the workload while honoring `dry_run: true` and `max_cost_usd`.

## Security rules

- A project listed under `project_rules.local_only` runs no adapter, including probes: an adapter can send data anywhere. See the [configuration reference](/fusion-bridge/reference/configuration/#project-rules).
- A `command` without a folder is looked up on `PATH`, skipping the project folder. A full path is used as it is.
- Non-loopback HTTP adapters must use `https://` (`redirect: "error"` is enforced by Layer 1).
- CLI adapters must emit pure JSON on `stdout` and send diagnostics to `stderr`.
- Never echo API keys or tokens in adapter responses.
