---
title: Architecture & Routing
description: Two-layer policy spine, deterministic Layer-1 airlock, context-floor guards, and single-GPU serialization.
---

import DiagramPicture from "../../../components/DiagramPicture.astro";

:::note[Plain-language summary]
Fusion Bridge sits between your frontier coding agent and local or opt-in cloud models. Node.js code inspects every request first, removes secrets, checks GPU memory, and only then dispatches the task.
:::

## Two-layer policy spine

1. **Layer 1 (Deterministic Node.js code):** Secret redaction (`src/safety/redact.mjs`), privacy airlock (`src/safety/airlock.mjs`), hard `max_cost_usd` cap, SSRF and redirect guard (`src/safety/ssrf.mjs`), path-traversal guard (`src/safety/path_guard.mjs`), and two-way prompt-injection fencing (`src/safety/fence.mjs`).
2. **Layer 2 (Capability router):** Structural difficulty grading, small-tier context-floor guard (bumping oversized payloads before dispatch), lockfile-first context packing (`src/router/pack.mjs`), cheap-first escalation capped at `max_escalations: 2`, and single-GPU `fusion_fanout` serialization.

## Smart routing and cross-family critique

<DiagramPicture
  lightSrc="/fusion-bridge/assets/routing-critique-light.svg"
  darkSrc="/fusion-bridge/assets/routing-critique-dark.svg"
  alt="Flowchart from Task or Code Diff through Context-Floor Check and Local Fast Tier to Verified Claim"
  label="Smart routing and cross-family critique diagram"
/>
