---
title: Design Decisions & Benchmark
description: Why Fusion Bridge keeps dependencies empty, avoids localhost HTTP proxies, and how it performs on an RTX 5070 Laptop GPU.
---

## Core design decisions

- **Zero runtime dependencies (`dependencies: {}`):** An MCP router reads workspace files and sits in front of API keys. Using only built-in Node.js 18+ modules eliminates transitive supply-chain risk.
- **Stdio MCP instead of a localhost HTTP proxy:** No open local port to bind, no DNS-rebinding surface, and clean child-process lifecycle per MCP host.
- **Verification over blind trust (`verification_needed: true`):** Small local models still invent symbols on complex changes, so every tool response instructs the host agent to verify cited paths and run tests.

## Reproducible RTX 5070 Laptop GPU benchmark

Measured locally on `Windows 11` (`NVIDIA GeForce RTX 5070 Laptop GPU`, `12,231 MiB` VRAM, `58°C`, `Intel Core Ultra 9 290HX Plus`) in `$0.00` `local-only` mode across `26` audit events (`22` local GPU calls packing `1.42 MiB` of workspace `file_paths` plus `4` cloud-egress attempts blocked by Layer 1):

| Backend & model | Tier / context | Calls | Prompt / completion tokens | Offloaded file bytes | Avg latency | Frontier saved (`$3/$15`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `ollama · gemma4:12b` | `fast · local` (`32K` ctx) | `12` | `56,409` / `5,174` (`61.6K`) | `733,098 bytes` | `29,176 ms` | `+$0.25` |
| `llama-server · gemma4-26b` | `fast · local` (`65K` ctx) | `6` | `49,079` / `182` (`49.3K`) | `511,633 bytes` | `34,724 ms` | `+$0.15` |
| `llama-server · qwen3.8-27b` | `deep · local` (`65K` ctx) | `4` | `1,868` / `159` (`2.0K`) | `218,028 bytes` | `25,602 ms` | `+$0.01` |
| `layer1-airlock` (cloud blocked) | `AIRLOCK_SECRET_DETECTED` | `4` | `0` (blocked pre-dispatch) | `22,632 bytes` | `0 ms` | `$0.00` (leak prevented) |

Session totals: `478.6K` tokens kept out of the host prompt (`98.8%` context avoided), `$0.00` spent vs `$0.40` Standard Frontier baseline (`$0.67` on Flagship `$5/$25`), `29` Layer-1 redactions, and `4` airlock blocks.
