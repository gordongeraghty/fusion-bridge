---
title: Security & Portability
description: Six compensating Layer-1 Node.js safety gates and G1-G12 cross-OS hardening audit.
---

import DiagramPicture from "../../../components/DiagramPicture.astro";

Every security and spend boundary executes in deterministic Node.js code before any network request or model call leaves your computer.

<DiagramPicture
  lightSrc="/fusion-bridge/assets/safety-stack-light.svg"
  darkSrc="/fusion-bridge/assets/safety-stack-dark.svg"
  alt="Six compensating Layer-1 Node.js safety gates from Secret Redaction through Injection Fence and Path Guard"
  label="Deterministic Layer-1 safety stack diagram"
/>

## Hardening controls (`G1` to `G12`)

- **Secret redaction (`G3`, `redact.mjs`):** Strips `.env*` diff hunks, private keys, DB URIs, JWTs, Stripe, Slack, Hugging Face, OpenAI, Anthropic, GitHub, AWS, Google, NVIDIA NIM (`nvapi-`), Groq (`gsk_`), and Bearer tokens.
- **Privacy airlock (`G12`, `airlock.mjs`):** Blocks cloud egress whenever secrets appear or `local_only` / `confidential` markers are set.
- **SSRF and redirect guard (`G7`, `ssrf.mjs`):** Requires HTTPS for non-loopback targets, blocks private/metadata IPs, and enforces `redirect: "error"`.
- **Two-way injection fencing (`G8`, `fence.mjs`):** Wraps untrusted content in randomized boundary tags and strips ANSI/control/role-spoofing markers from model replies and HTTP error bodies.
- **Cross-OS portability (`G6`):** Supports Windows, macOS (Apple Silicon unified memory), and Linux (NVIDIA, AMD ROCm, CPU-only) with zero runtime npm dependencies.

See `.github/SECURITY.md` for vulnerability reporting instructions.
